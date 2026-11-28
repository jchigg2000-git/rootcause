import { env } from "../../lib/server-env.ts";
import { jsonError, jsonResponse, readJsonBody } from "../../lib/http.ts";
import { createMachine, listMachines } from "../../lib/inventory.ts";
import { validateMachineInput } from "./contract.ts";

/** Sized to `validateMachineInput`: 4,000 maintenance chars at up to 3 UTF-8 bytes each, plus the short fields. */
const MAX_BODY_BYTES = 16 * 1024;

/** The machine inventory: list, and add. */
export async function GET() {
  const db = env.APP_DB;
  if (!db) return jsonError("Inventory storage is not configured on the server.", 500);

  return jsonResponse({ machines: await listMachines(db) });
}

export async function POST(request: Request) {
  const db = env.APP_DB;
  if (!db) return jsonError("Inventory storage is not configured on the server.", 500);

  const read = await readJsonBody(request, MAX_BODY_BYTES);
  if (!read.ok) return read.response;
  const body = read.body;

  const validated = validateMachineInput(body);
  if (!validated.ok) return jsonError(validated.error, 400);

  return jsonResponse({ machine: await createMachine(db, validated.value) }, 201);
}
