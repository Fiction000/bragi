// A stand-in for Electron's safeStorage: real AES-256-GCM under a key that lives only in this object, as the OS keeps
// DPAPI's or libsecret's. One instance is one user's OS keystore, so a second broker over it is the app started again.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export function fakeSafeStorage({ available = true, backend = 'gnome_libsecret' } = {}) {
  const key = randomBytes(32);
  const calls = [];
  return {
    calls,
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => backend,
    encryptString(text) {
      calls.push('encrypt');
      if (!available) throw new Error('Encryption is not available.');
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
      return Buffer.concat([Buffer.from('v10'), iv, cipher.getAuthTag(), body]);
    },
    decryptString(data) {
      calls.push('decrypt');
      if (!available) throw new Error('Decryption is not available.');
      const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(3, 15));
      decipher.setAuthTag(data.subarray(15, 31));
      return Buffer.concat([decipher.update(data.subarray(31)), decipher.final()]).toString('utf8');
    },
  };
}
