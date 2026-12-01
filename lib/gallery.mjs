import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { crc32, inflateSync } from 'node:zlib';
import { AppError } from './errors.mjs';

export const pictureIdPattern = /^[a-f0-9]{64}$/;
const pageSize = 24;
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const titlePrefix = Buffer.from('Title\0\0\0\0\0');
const firstChunkAfterHeader = signature.length + 25;
const untitled = 'Untitled picture';

export function pictureName(value) {
  const name = typeof value === 'string' ? value.trim().normalize('NFC') : '';
  if (!name || name.length > 60 || /[\p{Cc}\p{Cs}]/u.test(name)) {
    throw new AppError(400, 'Give your picture a name of up to 60 characters on one line.', 'picture_name_invalid');
  }
  return name;
}

function titleChunk(name) {
  const data = Buffer.concat([titlePrefix, Buffer.from(name)]);
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length);
  chunk.write('iTXt', 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

// Store our title in the same atomic file as the pixels. Discard supplied PNG metadata.
export function galleryPng(bytes, name) {
  const chunks = [signature];
  const compressed = [];
  let stride = 0;
  for (let offset = signature.length; offset + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(offset);
    const end = offset + size + 12;
    if (end > bytes.length) break;
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    if (type === 'IHDR' && offset === signature.length && size === 13) {
      const colourType = bytes[offset + 17];
      if (bytes[offset + 16] !== 8 || ![2, 6].includes(colourType) || bytes.readUIntBE(offset + 18, 3) !== 0) break;
      stride = 1 + bytes.readUInt32BE(offset + 8) * (colourType === 6 ? 4 : 3);
    } else if (type === 'IDAT' && stride) {
      compressed.push(bytes.subarray(offset + 8, end - 4));
    } else if (type === 'IEND' && compressed.length && size === 0 && end === bytes.length) {
      if (crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) break;
      const length = stride * bytes.readUInt32BE(20);
      try {
        const pixels = inflateSync(Buffer.concat(compressed), { maxOutputLength: length });
        if (pixels.length === length) {
          let row = 0;
          while (row < length && pixels[row] <= 4) row += stride;
          if (row === length) {
            chunks.splice(2, 0, titleChunk(name));
            return Buffer.concat([...chunks, bytes.subarray(offset, end)]);
          }
        }
      } catch { /* Invalid compressed image. */ }
      break;
    } else {
      if (!stride || !/^[a-z][A-Za-z]{3}$/.test(type)) break;
      offset = end;
      continue;
    }
    if (crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) break;
    chunks.push(bytes.subarray(offset, end));
    offset = end;
  }
  throw new AppError(400, 'Please submit a picture from the drawing canvas.');
}

export function createGallery(directory) {
  const filename = id => join(directory, `${id}.png`);
  async function writeAtomic(folder, file, data) {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const temporary = join(folder, `.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, data, { flag: 'wx', mode: 0o600 });
      await rename(temporary, join(folder, file));
    } finally {
      await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  }
  async function nameOf(id) {
    const file = await open(filename(id), 'r').catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!file) return null;
    try {
      const chunk = Buffer.alloc(256);
      const { bytesRead } = await file.read(chunk, 0, chunk.length, firstChunkAfterHeader);
      if (bytesRead < 12 || chunk.toString('ascii', 4, 8) !== 'iTXt') return untitled;
      const end = 8 + chunk.readUInt32BE(0);
      if (end + 4 > bytesRead || !chunk.subarray(8, 8 + titlePrefix.length).equals(titlePrefix)) return untitled;
      return chunk.toString('utf8', 8 + titlePrefix.length, end) || untitled;
    } finally { await file.close(); }
  }
  return {
    async save(image) {
      const id = createHash('sha256').update(image).digest('hex');
      await writeAtomic(directory, `${id}.png`, image);
      return id;
    },
    async recordSubmission({ pictureId, pictureUrl, age, email }) {
      const details = { pictureId, pictureUrl, age, email };
      const key = createHash('sha256').update(JSON.stringify({ pictureId, age, email })).digest('hex');
      await writeAtomic(join(directory, '.submissions'), `${key}.json`, JSON.stringify({
        ...details, savedAt: new Date().toISOString(),
      }) + '\n');
    },
    async list(after) {
      const files = await readdir(directory).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      const ids = files.filter(name => name.endsWith('.png')).map(name => name.slice(0, -4))
        .filter(id => pictureIdPattern.test(id) && (!after || id > after)).sort().slice(0, pageSize + 1);
      const more = ids.length > pageSize;
      if (more) ids.pop();
      const entries = (await Promise.all(ids.map(async id => [id, await nameOf(id)])))
        .filter(([, name]) => name !== null);
      return { pictures: entries.map(([id]) => id), names: Object.fromEntries(entries), next: more ? ids.at(-1) : null };
    },
    async name(id) {
      const name = await nameOf(id);
      if (name === null) throw new AppError(404, 'This picture could not be found.');
      return name;
    },
    async read(id) {
      try { return await readFile(filename(id)); }
      catch (error) {
        if (error.code === 'ENOENT') throw new AppError(404, 'This picture could not be found.');
        throw error;
      }
    },
  };
}
