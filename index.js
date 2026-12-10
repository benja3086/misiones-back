import express from "express";
import jwt from "jsonwebtoken";
import cors from "cors";
import { rateLimit } from "express-rate-limit";
import { ObjectId, MongoClient } from "mongodb";
import {
  CORS_ORIGINS,
  DB_NAME,
  JWT_SECRET,
  MONGO_URI,
  PORT,
} from "./config.js";
import { UserRepository, initUserRepository } from "./user-repository.js";

const client = new MongoClient(MONGO_URI);
await client.connect();
const db = client.db(DB_NAME);
const productos = db.collection("libros");
const ventas = db.collection("ventas");
await initUserRepository(db);

const app = express();
app.set("trust proxy", 1);
app.use(cors({ origin: CORS_ORIGINS, credentials: true }));
app.use(express.json({ limit: "100kb" }));

const authenticateToken = (req, res, next) => {
  const authorization = req.get("authorization") || "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (!match) return res.status(401).send({ error: "No autorizado" });

  try {
    req.user = jwt.verify(match[1], JWT_SECRET);
    return next();
  } catch {
    return res.status(401).send({ error: "No autorizado" });
  }
};

const requireAdmin = (req, res, next) => {
  if (req.user?.role !== "admin") {
    return res.status(403).send({ error: "No autorizado" });
  }
  return next();
};

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => res.status(429).send({ error: "Demasiados intentos. Intentá más tarde." }),
});

const parseId = (value) => {
  const id = Number.parseInt(value, 10);
  return Number.isNaN(id) ? null : id;
};

const withObjectId = (value, res) => {
  if (!ObjectId.isValid(value)) {
    res.status(400).send({ error: "ID inválido" });
    return null;
  }
  return new ObjectId(value);
};

app.get("/health", (_req, res) => res.send({ ok: true }));

app.post("/login", loginLimiter, async (req, res) => {
  try {
    const user = await UserRepository.login(req.body || {});
    const token = jwt.sign(
      { id: user._id, username: user.username, role: user.role },
      JWT_SECRET,
      { expiresIn: "8h" },
    );
    return res.send({ user, token });
  } catch (error) {
    return res.status(401).send({ error: error.message });
  }
});

app.post("/logout", (_req, res) => {
  res.send({ message: "Logout exitoso" });
});

app.get("/me", authenticateToken, (req, res) => {
  res.send({ user: req.user });
});

app.get("/protected", authenticateToken, (req, res) => {
  res.send({ user: req.user });
});

app.post("/register", authenticateToken, requireAdmin, async (req, res) => {
  try {
    const id = await UserRepository.create(req.body || {});
    return res.status(201).send({ id });
  } catch (error) {
    return res.status(400).send({ error: error.message });
  }
});

app.get("/productos", async (_req, res) => {
  res.send(await productos.find().toArray());
});

app.get("/productos/:id", async (req, res) => {
  const id = parseId(req.params.id);
  if (id === null) return res.status(400).send({ error: "ID inválido" });
  const producto = await productos.findOne({ id });
  if (!producto) return res.status(404).send({ error: "Producto no encontrado" });
  return res.send(producto);
});

app.post("/productos", authenticateToken, requireAdmin, async (req, res) => {
  const { nombre, precio } = req.body || {};
  if (!nombre || precio === undefined || precio === null || precio === "") {
    return res.status(400).send({ error: "Nombre y precio son obligatorios." });
  }
  const { _id: _ignoredId, id: _ignoredNumericId, ...datos } = req.body;
  const nuevo = { ...datos, id: Date.now() };
  await productos.insertOne(nuevo);
  return res.status(201).send(nuevo);
});

app.put("/productos/:id", authenticateToken, requireAdmin, async (req, res) => {
  const id = parseId(req.params.id);
  if (id === null) return res.status(400).send({ error: "ID inválido" });
  const { _id: _ignoredObjectId, __v: _ignoredVersion, id: _ignoredId, ...datos } = req.body || {};
  const producto = await productos.findOneAndUpdate(
    { id },
    { $set: datos },
    { returnDocument: "after" },
  );
  if (!producto) return res.status(404).send({ error: "Producto no encontrado" });
  return res.send(producto);
});

app.delete("/productos/:id", authenticateToken, requireAdmin, async (req, res) => {
  const id = parseId(req.params.id);
  if (id === null) return res.status(400).send({ error: "ID inválido" });
  const result = await productos.deleteOne({ id });
  if (result.deletedCount === 0) {
    return res.status(404).send({ error: "Producto no encontrado" });
  }
  return res.send({ ok: true });
});

app.post("/ventas", authenticateToken, async (req, res) => {
  const body = req.body || {};
  const id = parseId(body.producto?.id);
  if (id === null) return res.status(400).send({ error: "ID de producto inválido" });
  if (!["efectivo", "transferencia"].includes(body.metodoPago)) {
    return res.status(400).send({ error: "Método de pago inválido" });
  }

  const producto = await productos.findOneAndUpdate(
    { id, stock: { $gt: 0 } },
    { $inc: { stock: -1 } },
    { returnDocument: "before" },
  );
  if (!producto) {
    const existente = await productos.findOne({ id });
    if (!existente) return res.status(404).send({ error: "Producto no encontrado" });
    return res.status(400).send({ error: `Sin stock disponible: ${existente.nombre}` });
  }

  const fechaSolicitada = new Date(body.fecha);
  const fecha = body.fecha && !Number.isNaN(fechaSolicitada.getTime())
    ? fechaSolicitada
    : new Date();
  const proveedor = producto.provedor || producto.proveedor || producto.autor || null;
  const venta = {
    producto: {
      id: producto.id,
      nombre: producto.nombre,
      precio: producto.precio,
      precioCosto: producto.precioCosto || 0,
      codigo: producto.codigo || "",
      codigoBiblia: producto.codigoBiblia || "",
      categoria: body.producto?.categoria || producto.categoria || "Otros",
      provedor: producto.provedor || producto.proveedor || producto.autor || null,
      proveedor,
      autor: producto.autor || producto.provedor || producto.proveedor || null,
    },
    metodoPago: body.metodoPago,
    nombreComprador: body.nombreComprador || null,
    comentario: body.comentario || null,
    grupoVentaId: body.grupoVentaId || null,
    usuario: req.user.username,
    fecha,
  };

  try {
    const result = await ventas.insertOne(venta);
    venta._id = result.insertedId;
  } catch (error) {
    await productos.updateOne({ id }, { $inc: { stock: 1 } });
    throw error;
  }

  return res.status(201).send({ ok: true, venta });
});

app.get("/ventas", authenticateToken, async (req, res) => {
  const filtro = req.user.role === "admin" ? {} : { usuario: req.user.username };
  const lista = await ventas.find(filtro).sort({ fecha: -1 }).toArray();
  res.send(lista);
});

app.patch("/ventas/:id", authenticateToken, requireAdmin, async (req, res) => {
  const objectId = withObjectId(req.params.id, res);
  if (!objectId) return;
  const coloresPermitidos = ["verde", "amarillo", null];
  const { marcaColor } = req.body || {};
  if (!coloresPermitidos.includes(marcaColor)) {
    return res.status(400).send({ error: "Color de marca inválido" });
  }
  const venta = await ventas.findOneAndUpdate(
    { _id: objectId },
    { $set: { marcaColor } },
    { returnDocument: "after" },
  );
  if (!venta) return res.status(404).send({ error: "Venta no encontrada" });
  return res.send({ ok: true, venta });
});

app.delete("/ventas/:id", authenticateToken, async (req, res) => {
  const objectId = withObjectId(req.params.id, res);
  if (!objectId) return;
  const venta = await ventas.findOne({ _id: objectId });
  if (!venta) return res.status(404).send({ error: "Venta no encontrada" });
  if (req.user.role !== "admin" && venta.usuario !== req.user.username) {
    return res.status(403).send({ error: "No autorizado" });
  }
  await ventas.deleteOne({ _id: objectId });
  return res.send({ ok: true });
});

app.get("/usuarios", authenticateToken, requireAdmin, async (_req, res) => {
  res.send(await UserRepository.findAll());
});

app.delete("/usuarios/:id", authenticateToken, requireAdmin, async (req, res) => {
  if (req.params.id === req.user.id) {
    return res.status(400).send({ error: "No podés eliminar tu propio usuario." });
  }
  const removed = await UserRepository.remove(req.params.id);
  if (!removed) return res.status(404).send({ error: "Usuario no encontrado" });
  return res.send({ ok: true });
});

app.use((error, _req, res, next) => {
  console.error(error);
  if (res.headersSent) return next(error);
  return res.status(500).send({ error: "Error interno del servidor" });
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
