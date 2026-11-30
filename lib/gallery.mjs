import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { crc32, inflateSync } from 'node:zlib';
import { AppError } from './errors.mjs';

export const pictureIdPattern = /^[a-f0-9]{64}$/;
const pageSize = 24;
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// Keep the canvas pixels and discard ancillary chunks that could contain metadata.
export function galleryPng(bytes) {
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
          if (row === length) return Buffer.concat([...chunks, bytes.subarray(offset, end)]);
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
  return {
    async save(image) {
      const id = createHash('sha256').update(image).digest('hex');
      await mkdir(directory, { recursive: true });
      const temporary = join(directory, `.${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, image, { flag: 'wx' });
        await rename(temporary, filename(id));
      } finally {
        await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
      }
      return id;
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
      return { pictures: ids, next: more ? ids.at(-1) : null };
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
