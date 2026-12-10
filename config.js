import dotenv from "dotenv";

dotenv.config();

export const JWT_SECRET = (
  process.env.SECRET_JWT_KEY || process.env.JWT_SECRET || ""
).trim();
export const MONGO_URI = process.env.MONGO_URI || process.env.MONGO_LOCAL || "";
export const DB_NAME = process.env.DB_NAME || "misiones-libro";
export const CORS_ORIGINS = (
  process.env.CORS_ORIGINS ||
  "http://localhost:5173,https://tiendamisiones.vercel.app"
)
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);
export const PORT = Number.parseInt(process.env.PORT || "3000", 10);
export const SALT_ROUNDS = Number.parseInt(process.env.SALT_ROUNDS || "10", 10);

if (!JWT_SECRET) {
  throw new Error("Falta configurar SECRET_JWT_KEY o JWT_SECRET.");
}

if (!MONGO_URI) {
  throw new Error("Falta configurar MONGO_URI o MONGO_LOCAL.");
}

if (Number.isNaN(PORT) || Number.isNaN(SALT_ROUNDS)) {
  throw new Error("PORT y SALT_ROUNDS deben ser números válidos.");
}
