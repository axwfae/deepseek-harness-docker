/** DonSeTch publishes flat tarballs. Extract only regular, known payloads,
 * with bounded memory and no shell or system tar dependency. */
import { createReadStream } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
const FILES = new Set([
    'donsetch',
    'bladebro',
    'libonnxruntime.so',
    'libonnxruntime.dylib',
    'donsetch.exe',
    'bladebro.exe',
    'pdfium.dll',
    'onnxruntime.dll',
    'msvcp140.dll',
    'msvcp140_1.dll',
    'vcruntime140.dll',
    'vcruntime140_1.dll',
]);
const MAX_UNPACKED = 512 * 1024 * 1024;
function octal(field) {
    const text = field
        .toString('latin1')
        .replace(/[\0 ]+$/, '')
        .trim();
    if (!/^[0-7]+$/.test(text))
        throw new Error('invalid tar header');
    return parseInt(text, 8);
}
function entry(header) {
    const checksum = octal(header.subarray(148, 156));
    header.fill(32, 148, 156);
    if (header.reduce((sum, byte) => sum + byte, 0) !== checksum)
        throw new Error('tar checksum mismatch');
    const name = header.toString('latin1', 0, 100).split('\0')[0].replace(/^\.\//, '');
    const size = octal(header.subarray(124, 136));
    const type = header[156];
    if (type === 53 && (name === '' || name === '.') && size === 0)
        return { name: '', size };
    if ((type !== 0 && type !== 48) || header[345] !== 0 || !FILES.has(name) || !size || size > MAX_UNPACKED) {
        throw new Error('unexpected file, link or size in donsetch archive');
    }
    return { name, size };
}
export async function extract(tarball, dest, signal) {
    await mkdir(dest, { mode: 0o700 });
    const unpacked = createGunzip({ chunkSize: 128 * 1024 });
    await pipeline(createReadStream(tarball), unpacked, async () => {
        const header = Buffer.alloc(512);
        let offset = 0;
        let remaining = 0;
        let padding = 0;
        let total = 0;
        let entries = 0;
        let ended = false;
        let file;
        try {
            // Let pipeline tear down the streams on failure. Destroying the
            // iterator first can replace the validation error with AbortError.
            for await (const chunk of unpacked.iterator({ destroyOnReturn: false })) {
                total += chunk.length;
                if (total > MAX_UNPACKED)
                    throw new Error('extracted release exceeds 512 MiB');
                let pos = 0;
                while (pos < chunk.length) {
                    if (remaining) {
                        const len = Math.min(remaining, chunk.length - pos);
                        const { bytesWritten } = await file.write(chunk, pos, len);
                        if (!bytesWritten)
                            throw new Error('could not write extracted release');
                        pos += bytesWritten;
                        remaining -= bytesWritten;
                        if (!remaining) {
                            await file.close();
                            file = undefined;
                        }
                    }
                    else if (padding) {
                        const len = Math.min(padding, chunk.length - pos);
                        padding -= len;
                        pos += len;
                    }
                    else {
                        const len = chunk.copy(header, offset, pos, pos + 512 - offset);
                        pos += len;
                        offset += len;
                        if (offset < 512)
                            continue;
                        offset = 0;
                        if (header.every((b) => b === 0)) {
                            ended = true;
                            continue;
                        }
                        if (ended || ++entries > 32)
                            throw new Error('unexpected tar entry');
                        const { name, size } = entry(header);
                        if (!name)
                            continue;
                        file = await open(join(dest, name), 'wx', /^(donsetch|bladebro)(\.exe)?$/.test(name) ? 0o700 : 0o600);
                        remaining = size;
                        padding = (512 - (size % 512)) % 512;
                    }
                }
            }
            if (!ended || remaining || offset || padding)
                throw new Error('truncated donsetch archive');
        }
        finally {
            await file?.close();
        }
    }, { signal });
}
