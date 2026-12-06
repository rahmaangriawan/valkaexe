import { platform } from "../platform";
import { E } from "../shared/messages";
import { LEGACY_SECRET_SERVICE, SECRET_SERVICE } from "./paths";

/**
 * Passwords live in the OS secret store (macOS Keychain / Windows Credential Manager),
 * never in a plaintext JSON file. Bun.secrets is tried first; the platform fallback
 * handles environments where Bun.secrets fails.
 */
async function set(service: string, name: string, value: string): Promise<void> {
  try {
    await Bun.secrets.set({ service, name, value });
    return;
  } catch {}
  try {
    await platform.secrets.set(service, name, value);
    return;
  } catch {
    throw E("keychain.save");
  }
}

async function get(service: string, name: string): Promise<string | null> {
  try {
    return await Bun.secrets.get({ service, name });
  } catch {}
  return platform.secrets.get(service, name);
}

async function remove(service: string, name: string): Promise<void> {
  try {
    if (await Bun.secrets.delete({ service, name })) return;
  } catch {}
  await platform.secrets.remove(service, name);
}

export async function setSecret(name: string, value: string): Promise<void> {
  await set(SECRET_SERVICE, name, value);
  // A stale copy under the old name would come back if this one were deleted later.
  if (LEGACY_SECRET_SERVICE) await remove(LEGACY_SECRET_SERVICE, name).catch(() => {});
}

export async function getSecret(name: string): Promise<string | null> {
  const value = await get(SECRET_SERVICE, name);
  if (value != null || !LEGACY_SECRET_SERVICE) return value;

  const legacy = await get(LEGACY_SECRET_SERVICE, name);
  if (legacy == null) return null;
  try {
    await set(SECRET_SERVICE, name, legacy);
    await remove(LEGACY_SECRET_SERVICE, name);
  } catch {}
  return legacy;
}

export async function deleteSecret(name: string): Promise<void> {
  await remove(SECRET_SERVICE, name);
  if (LEGACY_SECRET_SERVICE) await remove(LEGACY_SECRET_SERVICE, name);
}
