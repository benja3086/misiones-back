import test, { before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import { MongoClient, ObjectId } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";

const ROOT = new URL("../", import.meta.url);
const TEST_SECRET = "test-only-secret-never-use-in-production";
const TEST_PASSWORD = "password123";
let memory;
let client;
let db;
let child;
let port;
let childLogs = "";
let ipSequence = 2;
const admin = { _id: "admin-id", username: "adminuser", role: "admin" };
const sellerA = { _id: "seller-a-id", username: "sellerA", role: "vendedor" };
const sellerB = { _id: "seller-b-id", username: "sellerB", role: "vendedor" };
const product = {
  id: 501,
  nombre: "Libro de prueba",
  precio: 1200,
  precioCosto: 500,
  codigo: "COD-1",
  codigoBiblia: "BIB-1",
  categoria: "Libros",
  provedor: "Editorial",
  proveedor: "Editorial",
  autor: "Autora",
  stock: 20,
};

const addCase = (name, fn) => test(name, { timeout: 30_000 }, fn);

const sanitizedEnv = () => {
  const env = { ...process.env };
  for (const key of ["MONGO_URI", "MONGO_LOCAL", "SECRET_JWT_KEY", "JWT_SECRET"]) {
    delete env[key];
  }
  return env;
};

const freePort = async () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const { port: assigned } = server.address();
    server.close((error) => error ? reject(error) : resolve(assigned));
  });
});

const baseUrl = () => `http://127.0.0.1:${port}`;

const request = (path, options = {}, ip = `10.0.0.${ipSequence++}`) => fetch(`${baseUrl()}${path}`, {
  ...options,
  headers: {
    "content-type": "application/json",
    "x-forwarded-for": ip,
    ...(options.headers || {}),
  },
});

const send = (path, method, body, token, ip) => request(path, {
  method,
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  headers: token ? { authorization: `Bearer ${token}` } : {},
}, ip);

const login = async (username, password, ip) => {
  const res = await send("/login", "POST", { username, password }, null, ip);
  return { res, data: await res.json() };
};

const getToken = async (username, ip) => {
  const { res, data } = await login(username, TEST_PASSWORD, ip);
  assert.equal(res.status, 200);
  return data.token;
};

const seed = async () => {
  const hash = await bcrypt.hash(TEST_PASSWORD, 4);
  await db.collection("usuarios").insertMany([
    { ...admin, password: hash },
    { ...sellerA, password: hash },
    { ...sellerB, password: hash },
  ]);
  await db.collection("libros").insertOne({ ...product });
};

const startServer = async () => {
  port = await freePort();
  childLogs = "";
  child = spawn(process.execPath, ["index.js"], {
    cwd: new URL("../", import.meta.url),
    env: {
      ...sanitizedEnv(),
      MONGO_URI: memory.getUri(),
      SECRET_JWT_KEY: TEST_SECRET,
      PORT: String(port),
      SALT_ROUNDS: "4",
      CORS_ORIGINS: "http://localhost:5173",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8").on("data", (chunk) => { childLogs += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { childLogs += chunk; });
  child.on("error", (error) => { childLogs += String(error); });

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`API terminó al iniciar:\n${childLogs}`);
    try {
      const response = await fetch(`${baseUrl()}/health`);
      if (response.ok) return;
    } catch {
      // El servidor todavía se está iniciando.
    }
    await delay(100);
  }
  child.kill();
  throw new Error(`La API no respondió en /health:\n${childLogs}`);
};

const stopServer = async () => {
  if (!child || child.exitCode !== null) return;
  child.kill();
  await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    delay(3_000),
  ]);
  if (child.exitCode === null) child.kill("SIGKILL");
};

const startExpectedFailure = (overrides = {}) => {
  const env = {
    ...sanitizedEnv(),
    MONGO_URI: "mongodb://127.0.0.1:1",
    SECRET_JWT_KEY: TEST_SECRET,
    ...overrides,
  };
  return spawnSync(process.execPath, ["--input-type=module", "-e", "import('./config.js')"], {
    cwd: new URL("../", import.meta.url),
    env,
    encoding: "utf8",
    timeout: 5_000,
  });
};

before(async () => {
  memory = await MongoMemoryServer.create();
  client = new MongoClient(memory.getUri());
  await client.connect();
  db = client.db("misiones-libro");
  await startServer();
});

beforeEach(async () => {
  await Promise.all([
    db.collection("usuarios").deleteMany({}),
    db.collection("libros").deleteMany({}),
    db.collection("ventas").drop().catch(() => {}),
  ]);
  await seed();
});

after(async () => {
  await stopServer();
  await client?.close();
  await memory?.stop();
});

addCase("1. El proceso falla si falta SECRET_JWT_KEY o MONGO_URI", () => {
  const missingSecret = startExpectedFailure({ SECRET_JWT_KEY: "", MONGO_URI: "mongodb://127.0.0.1:1" });
  const missingMongo = startExpectedFailure({ MONGO_URI: "", SECRET_JWT_KEY: TEST_SECRET });
  assert.notEqual(missingSecret.status, 0);
  assert.match(missingSecret.stderr, /Falta configurar SECRET_JWT_KEY/);
  assert.notEqual(missingMongo.status, 0);
  assert.match(missingMongo.stderr, /Falta configurar MONGO_URI/);
});

addCase("2. GET /health devuelve 200 y { ok: true }", async () => {
  const res = await request("/health");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
});

addCase("3. Login correcto devuelve usuario sin password y token", async () => {
  const { res, data } = await login(admin.username, TEST_PASSWORD);
  assert.equal(res.status, 200);
  assert.ok(data.user && data.token);
  assert.equal(Object.hasOwn(data.user, "password"), false);
});

addCase("4. Usuario inexistente y contraseña incorrecta dan igual status y mensaje", async () => {
  const missing = await login("noexiste", TEST_PASSWORD);
  const wrong = await login(admin.username, "incorrecta");
  assert.equal(missing.res.status, wrong.res.status);
  assert.equal(missing.data.error, "Usuario o contraseña incorrectos.");
  assert.equal(wrong.data.error, missing.data.error);
});

addCase("5. Login inválido responde 401 y el server sigue vivo", async () => {
  const missing = await request("/login", { method: "POST", body: "{}" });
  const nonStrings = await send("/login", "POST", { username: { $ne: null }, password: { $ne: null } });
  assert.equal(missing.status, 401);
  assert.equal(nonStrings.status, 401);
  assert.equal((await request("/health")).status, 200);
});

addCase("6. El intento 11 desde una IP recibe 429 JSON", async () => {
  const ip = "10.99.0.1";
  let last;
  for (let index = 0; index < 11; index += 1) {
    last = await send("/login", "POST", { username: "ausente", password: TEST_PASSWORD }, null, ip);
    if (index < 10) await last.arrayBuffer();
  }
  assert.equal(last.status, 429);
  assert.equal(typeof (await last.json()).error, "string");
});

addCase("7. Sin token, basura, firma ajena y vencido responden 401", async () => {
  const noToken = await request("/protected");
  const badToken = await request("/protected", { headers: { authorization: "Bearer basura" } });
  const wrongSecret = jwt.sign({ username: "sellerA", role: "vendedor" }, "otro-secreto");
  const foreign = await request("/protected", { headers: { authorization: `Bearer ${wrongSecret}` } });
  const expiredToken = jwt.sign({ username: "sellerA", role: "vendedor" }, TEST_SECRET, { expiresIn: -1 });
  const expired = await request("/protected", { headers: { authorization: `Bearer ${expiredToken}` } });
  for (const response of [noToken, badToken, foreign, expired]) assert.equal(response.status, 401);
});

addCase("8. Los errores no exponen SECRET_JWT_KEY", async () => {
  const responses = [
    await request("/protected"),
    await send("/login", "POST", { username: "missing", password: TEST_PASSWORD }),
    await request("/productos/abc"),
    await send("/login", "POST", { username: admin.username, password: "bad" }),
    await send("/ventas", "POST", { producto: { id: "bad" }, metodoPago: "efectivo" }, jwt.sign(admin, TEST_SECRET)),
  ];
  for (const response of responses) {
    const text = await response.text();
    assert.equal(text.includes(TEST_SECRET), false);
  }
});

addCase("9. Register exige admin, valida el rol y permite login del usuario nuevo", async () => {
  const noToken = await send("/register", "POST", { username: "sellerNew", password: TEST_PASSWORD });
  const sellerToken = await getToken(sellerA.username);
  const seller = await send("/register", "POST", { username: "sellerNew", password: TEST_PASSWORD }, sellerToken);
  const adminToken = await getToken(admin.username);
  const invalidRole = await send("/register", "POST", { username: "sellerNew", password: TEST_PASSWORD, role: "superuser" }, adminToken);
  const created = await send("/register", "POST", { username: " sellerNew ", password: TEST_PASSWORD, role: "vendedor" }, adminToken);
  const duplicate = await send("/register", "POST", { username: "sellerNew", password: TEST_PASSWORD }, adminToken);
  const loginNew = await login("sellerNew", TEST_PASSWORD);
  assert.equal(noToken.status, 401);
  assert.equal(seller.status, 403);
  assert.equal(invalidRole.status, 400);
  assert.equal(created.status, 201);
  assert.equal(duplicate.status, 400);
  assert.equal(loginNew.res.status, 200);
});

addCase("10. Solo admin puede crear, editar y borrar productos", async () => {
  const sellerToken = await getToken(sellerA.username);
  const adminToken = await getToken(admin.username);
  assert.equal((await send("/productos", "POST", { nombre: "Nuevo", precio: 1 }, sellerToken)).status, 403);
  assert.equal((await send("/productos/501", "PUT", { nombre: "Cambio" }, sellerToken)).status, 403);
  assert.equal((await send("/productos/501", "DELETE", undefined, sellerToken)).status, 403);
  assert.equal((await send("/productos", "POST", { nombre: "Nuevo", precio: 1 }, adminToken)).status, 201);
  assert.equal((await send("/productos/501", "PUT", { nombre: "Editado" }, adminToken)).status, 200);
  assert.equal((await send("/productos/501", "DELETE", undefined, adminToken)).status, 200);
});

addCase("11. Vendedor solo ve sus ventas y admin ve todas", async () => {
  await db.collection("ventas").insertMany([
    { usuario: sellerA.username, producto: { id: 501 }, fecha: new Date() },
    { usuario: sellerB.username, producto: { id: 501 }, fecha: new Date() },
  ]);
  const sellerToken = await getToken(sellerA.username);
  const adminToken = await getToken(admin.username);
  const own = await (await request("/ventas", { headers: { authorization: `Bearer ${sellerToken}` } })).json();
  const all = await (await request("/ventas", { headers: { authorization: `Bearer ${adminToken}` } })).json();
  assert.equal(own.length, 1);
  assert.equal(own[0].usuario, sellerA.username);
  assert.equal(all.length, 2);
});

addCase("12. DELETE venta aplica propiedad, admin, 404 y ObjectId inválido", async () => {
  const [ownId, otherId, adminId] = [new ObjectId(), new ObjectId(), new ObjectId()];
  await db.collection("ventas").insertMany([
    { _id: ownId, usuario: sellerA.username },
    { _id: otherId, usuario: sellerB.username },
    { _id: adminId, usuario: sellerB.username },
  ]);
  const sellerToken = await getToken(sellerA.username);
  const adminToken = await getToken(admin.username);
  assert.equal((await send(`/ventas/${ownId}`, "DELETE", undefined, sellerToken)).status, 200);
  assert.equal((await send(`/ventas/${otherId}`, "DELETE", undefined, sellerToken)).status, 403);
  assert.ok(await db.collection("ventas").findOne({ _id: otherId }));
  assert.equal((await send(`/ventas/${adminId}`, "DELETE", undefined, adminToken)).status, 200);
  assert.equal((await send(`/ventas/${new ObjectId()}`, "DELETE", undefined, adminToken)).status, 404);
  assert.equal((await send("/ventas/invalido", "DELETE", undefined, adminToken)).status, 400);
});

addCase("13. PATCH venta es solo admin y valida el color", async () => {
  const id = new ObjectId();
  await db.collection("ventas").insertOne({ _id: id, usuario: sellerA.username });
  const sellerToken = await getToken(sellerA.username);
  const adminToken = await getToken(admin.username);
  assert.equal((await send(`/ventas/${id}`, "PATCH", { marcaColor: "verde" }, sellerToken)).status, 403);
  assert.equal((await send(`/ventas/${id}`, "PATCH", { marcaColor: "verde" }, adminToken)).status, 200);
  assert.equal((await send(`/ventas/${id}`, "PATCH", { marcaColor: "rojo" }, adminToken)).status, 400);
});

addCase("14. DELETE usuario protege vendedor, autoeliminación y usuario inexistente", async () => {
  const adminToken = await getToken(admin.username);
  const sellerToken = await getToken(sellerA.username);
  assert.equal((await send(`/usuarios/${admin._id}`, "DELETE", undefined, adminToken)).status, 400);
  assert.equal((await send("/usuarios/no-existe", "DELETE", undefined, adminToken)).status, 404);
  assert.equal((await send(`/usuarios/${sellerB._id}`, "DELETE", undefined, sellerToken)).status, 403);
});

addCase("15. GET producto valida ID y devuelve 404 cuando no existe", async () => {
  assert.equal((await request("/productos/abc")).status, 400);
  assert.equal((await request("/productos/999999")).status, 404);
});

addCase("16. POST producto valida nombre y precio e ignora IDs enviados", async () => {
  const token = await getToken(admin.username);
  assert.equal((await send("/productos", "POST", { precio: 5 }, token)).status, 400);
  assert.equal((await send("/productos", "POST", { nombre: "Sin precio" }, token)).status, 400);
  const res = await send("/productos", "POST", { id: 2, _id: "falso", nombre: "Generado", precio: 5, stock: 1 }, token);
  const created = await res.json();
  assert.equal(res.status, 201);
  assert.notEqual(created.id, 2);
  assert.notEqual(created._id, "falso");
  assert.ok(await db.collection("libros").findOne({ id: created.id }));
});

addCase("17. PUT producto ignora el id del body", async () => {
  const token = await getToken(admin.username);
  const res = await send("/productos/501", "PUT", { id: 999, nombre: "Actualizado" }, token);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).id, 501);
});

addCase("18. DELETE producto inexistente devuelve 404", async () => {
  const token = await getToken(admin.username);
  assert.equal((await send("/productos/999999", "DELETE", undefined, token)).status, 404);
});

addCase("19. Diez ventas concurrentes con stock uno producen solo una venta", async () => {
  const sellerToken = await getToken(sellerA.username);
  const source = db.collection("libros");
  for (let repeat = 0; repeat < 5; repeat += 1) {
    const id = 600 + repeat;
    await source.insertOne({ ...product, id, stock: 1 });
    const responses = await Promise.all(Array.from({ length: 10 }, () => send("/ventas", "POST", {
      producto: { id }, metodoPago: "efectivo",
    }, sellerToken)));
    const statuses = await Promise.all(responses.map((response) => response.status));
    assert.equal(statuses.filter((status) => status === 201).length, 1);
    assert.equal(statuses.filter((status) => status === 400).length, 9);
    assert.equal((await source.findOne({ id })).stock, 0);
    assert.equal(await db.collection("ventas").countDocuments({ "producto.id": id }), 1);
  }
});

addCase("20. Venta valida stock, existencia, método de pago e ID", async () => {
  const token = await getToken(sellerA.username);
  await db.collection("libros").insertOne({ ...product, id: 700, nombre: "Agotado", stock: 0 });
  const noStock = await send("/ventas", "POST", { producto: { id: 700 }, metodoPago: "efectivo" }, token);
  assert.equal(noStock.status, 400);
  assert.match((await noStock.json()).error, /Agotado/);
  assert.equal((await send("/ventas", "POST", { producto: { id: 999 }, metodoPago: "efectivo" }, token)).status, 404);
  assert.equal((await send("/ventas", "POST", { producto: { id: 501 }, metodoPago: "cheque" }, token)).status, 400);
  assert.equal((await send("/ventas", "POST", { producto: { id: "abc" }, metodoPago: "efectivo" }, token)).status, 400);
});

addCase("21. Precio y costos guardados siempre salen de la base", async () => {
  const token = await getToken(sellerA.username);
  const res = await send("/ventas", "POST", {
    producto: { id: 501, nombre: "Falso", precio: 1, precioCosto: 0, provedor: "Falso" },
    metodoPago: "efectivo",
  }, token);
  const { venta } = await res.json();
  assert.equal(res.status, 201);
  assert.equal(venta.producto.nombre, product.nombre);
  assert.equal(venta.producto.precio, product.precio);
  assert.equal(venta.producto.precioCosto, product.precioCosto);
  assert.equal(venta.producto.provedor, product.provedor);
});

addCase("22. Venta conserva fecha, grupo y datos catalogales; fecha inválida usa ahora", async () => {
  const token = await getToken(sellerA.username);
  const expectedDate = "2025-01-02T12:00:00.000Z";
  const res = await send("/ventas", "POST", {
    producto: { id: 501, categoria: "Categoría elegida" },
    metodoPago: "transferencia",
    grupoVentaId: "grupo-123",
    fecha: expectedDate,
  }, token);
  const { venta } = await res.json();
  assert.equal(res.status, 201);
  assert.equal(new Date(venta.fecha).toISOString(), expectedDate);
  assert.equal(venta.grupoVentaId, "grupo-123");
  assert.equal(venta.producto.codigo, product.codigo);
  assert.equal(venta.producto.codigoBiblia, product.codigoBiblia);
  assert.equal(venta.producto.categoria, "Categoría elegida");

  const before = Date.now();
  const invalid = await send("/ventas", "POST", { producto: { id: 501 }, metodoPago: "efectivo", fecha: "no-es-fecha" }, token);
  const invalidData = await invalid.json();
  const savedAt = new Date(invalidData.venta.fecha).getTime();
  assert.equal(invalid.status, 201);
  assert.ok(savedAt >= before - 2_000 && savedAt <= Date.now() + 2_000);
});

addCase("23. Si MongoDB rechaza la venta, el stock se devuelve", async () => {
  const token = await getToken(sellerA.username);
  await db.command({ collMod: "ventas", validator: { $jsonSchema: { bsonType: "object", required: ["campoRechazado"] } }, validationLevel: "strict", validationAction: "error" }).catch(async () => {
    await db.createCollection("ventas", { validator: { $jsonSchema: { bsonType: "object", required: ["campoRechazado"] } } });
  });
  try {
    const res = await send("/ventas", "POST", { producto: { id: 501 }, metodoPago: "efectivo" }, token);
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { error: "Error interno del servidor" });
    assert.equal((await db.collection("libros").findOne({ id: 501 })).stock, product.stock);
  } finally {
    await db.command({ collMod: "ventas", validator: {}, validationLevel: "off" });
  }
});

addCase("24. JSON roto devuelve respuesta JSON sin stack y el server sigue vivo", async () => {
  const res = await request("/login", { method: "POST", body: "{ roto" });
  const contentType = res.headers.get("content-type") || "";
  const body = await res.text();
  assert.match(contentType, /application\/json/);
  assert.deepEqual(JSON.parse(body), { error: "Error interno del servidor" });
  assert.equal(body.includes("SyntaxError"), false);
  assert.equal((await request("/health")).status, 200);
});
