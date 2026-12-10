// @ts-check
"use strict";
/**
 * Your key, kept with the gateway it was saved for (no `vscode`, tested under node).
 *
 * There's one saved key. It used to go to whatever address the endpoint setting held, so typing a new gateway's
 * address sent the old gateway's key there at once (the models are listed as soon as the address is saved), before
 * you'd been asked for anything. A key now goes only to the gateway it was saved for: its scheme, host and port. For
 * any other, there's no key until you give one.
 */

/** A gateway as a key is tied to it: scheme, host and port ("" for an address that isn't one). @param {unknown} endpoint */
function gatewayOf(endpoint) {
  try {
    const url = new URL(String(endpoint ?? "").trim());
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin.toLowerCase() : "";
  } catch { return ""; }
}

/** Prefix for the atomic single-record `{ v: 1, origin, key }` format (NUL byte cannot appear in HTTP auth headers). */
const RECORD_PREFIX = "\u0000solder-key-v1:";

/** Pack key + gateway origin into one atomic SecretStorage string. @param {string} key @param {string} origin */
function packRecord(key, origin) {
  return RECORD_PREFIX + JSON.stringify({ v: 1, origin, key });
}

/** Unpack an atomic single-record value, or return null if the stored string is in the legacy raw-key format. @param {string} raw */
function unpackRecord(raw) {
  if (!raw || !raw.startsWith(RECORD_PREFIX)) return null;
  try {
    const parsed = JSON.parse(raw.slice(RECORD_PREFIX.length));
    if (parsed && parsed.v === 1 && typeof parsed.key === "string" && typeof parsed.origin === "string") {
      return { key: parsed.key, origin: parsed.origin };
    }
  } catch { /* corrupt record treated as empty */ }
  return { key: "", origin: "" };
}

class SavedKey {
  /**
   * @param {{get(name: string): PromiseLike<string | undefined>, store(name: string, value: string): PromiseLike<void>, delete(name: string): PromiseLike<void>}} secrets
   *   VS Code's secret storage
   * @param {string} name the secret's name; stores `{ origin, key }` atomically under one entry (migrating legacy two-key entries)
   * @param {() => {endpoint: string, trusted?: boolean}} now the endpoint as it's set now, and whether your organization
   *   sets it (then the key follows the address: it's theirs to move)
   */
  constructor(secrets, name, now) {
    this.secrets = secrets;
    this.name = name;
    this.forName = name + ".gateway";
    this.now = now;
    /** @type {Promise<any>} serializes get()/save()/migration inside this host so legacy reads cannot overwrite concurrent saves */
    this._queue = Promise.resolve();
  }

  /** @template T @param {() => Promise<T>} fn @returns {Promise<T>} */
  _serial(fn) {
    const run = this._queue.catch(() => {}).then(fn);
    this._queue = run.then(() => {}, () => {});
    return run;
  }

  /** Read either the atomic single-record entry or migrate-read a legacy two-key entry, re-verifying against concurrent writes. */
  async _read() {
    for (let attempt = 0; attempt < 3; attempt++) {
      const raw = (await this.secrets.get(this.name)) ?? "";
      if (!raw) return { key: "", origin: "", legacy: false };
      const packed = unpackRecord(raw);
      if (packed) return { key: packed.key, origin: packed.origin, legacy: false };
      const savedOrigin = (await this.secrets.get(this.forName)) ?? "";
      // Re-read main entry: if another writer replaced the legacy key and deleted `.gateway` mid-read, retry instead of pairing stale raw with "".
      const confirm = (await this.secrets.get(this.name)) ?? "";
      if (confirm !== raw) continue;
      return { key: raw, origin: savedOrigin, legacy: true };
    }
    return { key: "", origin: "", legacy: false };
  }

  /** Persist key + origin atomically in one SecretStorage record and remove any legacy companion key. */
  async _storeAtomic(/** @type {string} */ key, /** @type {string} */ origin) {
    await this.secrets.store(this.name, packRecord(key, origin));
    try { await this.secrets.delete(this.forName); } catch { /* legacy key already gone */ }
  }

  /** Whether any key is saved, whichever gateway it's for. */
  async any() {
    return !!(await this._read()).key;
  }

  /**
   * The key for a gateway (the one set now, unless given): "" when none is saved, or the one saved is another
   * gateway's. A key saved before Solder kept the gateway with it is taken as this gateway's, once.
   * @param {string} [endpoint]
   */
  async get(endpoint) {
    return this._serial(async () => {
      const set = this.now();
      const gateway = gatewayOf(endpoint ?? set.endpoint);
      const rec = await this._read();
      if (!rec.key || !gateway) return "";
      if (rec.origin === gateway) {
        if (rec.legacy) {
          const still = (await this.secrets.get(this.name)) ?? "";
          if (still !== rec.key) {
            const packed = unpackRecord(still);
            return packed && packed.origin === gateway ? packed.key : "";
          }
          await this._storeAtomic(rec.key, gateway);
        }
        return rec.key;
      }
      // Your organization's address (and only the one it sets) takes the key with it.
      const follows = !!set.trusted && gateway === gatewayOf(set.endpoint);
      if (rec.origin && !follows) return "";
      if (rec.legacy) {
        const still = (await this.secrets.get(this.name)) ?? "";
        if (still !== rec.key) {
          const packed = unpackRecord(still);
          return packed && packed.origin === gateway ? packed.key : "";
        }
      }
      await this._storeAtomic(rec.key, gateway);
      return rec.key;
    });
  }

  /** Whether a key is saved, but for another gateway than this one (so this one has none yet). @param {string} [endpoint] */
  async elsewhere(endpoint) {
    if (!gatewayOf(endpoint ?? this.now().endpoint)) return false; // no gateway set: nothing to be another's
    return (await this.any()) && !(await this.get(endpoint));
  }

  /** Save a key for a gateway (the one set now, unless given); "" removes the saved key. @param {string} key @param {string} [endpoint] */
  async save(key, endpoint) {
    return this._serial(async () => {
      const value = String(key ?? "").trim();
      if (!value) {
        await this.secrets.delete(this.name);
        try { await this.secrets.delete(this.forName); } catch { /* ignore */ }
        return;
      }
      const gateway = gatewayOf(endpoint ?? this.now().endpoint);
      // Single atomic write binds key + gateway origin together so concurrent reads/writes can never mispair them.
      await this._storeAtomic(value, gateway);
    });
  }
}

module.exports = { SavedKey, gatewayOf, packRecord, unpackRecord };
