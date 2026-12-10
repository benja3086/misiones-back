import crypto from "crypto";
import bcrypt from "bcrypt";
import { SALT_ROUNDS } from "./config.js";

let usersCollection;
const DUMMY_PASSWORD_HASH =
  "$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";

export const initUserRepository = async (db) => {
  usersCollection = db.collection("usuarios");
  await usersCollection.createIndex({ username: 1 }, { unique: true });
};

export class UserRepository {
  static async create({ username, password, role = "vendedor" } = {}) {
    if (typeof username !== "string") {
      throw new Error("El nombre de usuario debe ser una cadena de caracteres.");
    }
    username = username.trim();
    Validation.username(username);
    Validation.password(password);
    if (!["admin", "vendedor"].includes(role)) {
      throw new Error("El rol debe ser admin o vendedor.");
    }

    const id = crypto.randomUUID();
    const hashedPassword = await bcrypt.hash(password, SALT_ROUNDS);

    await usersCollection.insertOne({
      _id: id,
      username,
      password: hashedPassword,
      role,
      creadoEn: new Date(),
      ultimoLogin: null,
    });

    return id;
  }

  static async login({ username, password } = {}) {
    if (typeof username !== "string" || typeof password !== "string") {
      await bcrypt.compare("", DUMMY_PASSWORD_HASH);
      throw new Error("Usuario o contraseña incorrectos.");
    }

    const user = await usersCollection.findOne({ username: username.trim() });
    const passwordMatches = await bcrypt.compare(
      password,
      user?.password || DUMMY_PASSWORD_HASH,
    );

    if (!user || !passwordMatches) {
      throw new Error("Usuario o contraseña incorrectos.");
    }

    await usersCollection.updateOne(
      { _id: user._id },
      { $set: { ultimoLogin: new Date() } },
    );

    const { password: _password, ...publicUser } = user;
    return publicUser;
  }

  static async findAll() {
    const users = await usersCollection.find().toArray();
    return users.map(({ password: _password, ...user }) => user);
  }

  static async remove(id) {
    const result = await usersCollection.deleteOne({ _id: id });
    return result.deletedCount > 0;
  }
}

class Validation {
  static username(username) {
    if (username.length < 3) {
      throw new Error("El nombre de usuario debe tener al menos 3 caracteres.");
    }
  }

  static password(password) {
    if (password.length < 6) {
      throw new Error("La contraseña debe tener al menos 6 caracteres.");
    }
  }
}
