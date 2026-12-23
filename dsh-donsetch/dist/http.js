/** Each request owns its connection. The same deadline covers DNS,
 * redirects, headers and streaming the final response. */
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
function checkedURL(input, base) {
    let url;
    try {
        url = new URL(input, base);
    }
    catch {
        throw new Error('invalid release URL');
    }
    const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
    if (url.username ||
        url.password ||
        (url.protocol !== 'https:' && !(url.protocol === 'http:' && local && base?.protocol !== 'https:'))) {
        throw new Error('release URLs and redirects require HTTPS without credentials');
    }
    return url;
}
export async function get(url, timeoutMs, signal, consume) {
    const timer = AbortSignal.timeout(timeoutMs);
    const cancel = signal ? AbortSignal.any([signal, timer]) : timer;
    let target = checkedURL(url);
    try {
        for (let redirects = 0;; redirects++) {
            cancel.throwIfAborted();
            const request = target.protocol === 'https:' ? httpsRequest : httpRequest;
            const res = await new Promise((resolve, reject) => {
                const req = request(target, {
                    agent: false,
                    signal: cancel,
                    headers: { 'user-agent': 'donsetch-dsh-plugin' },
                }, resolve);
                req.on('error', reject);
                req.end();
            });
            try {
                const status = res.statusCode;
                if (status === 200)
                    return await consume(res, cancel);
                if (status && [301, 302, 303, 307, 308].includes(status) && res.headers.location) {
                    if (redirects >= 5)
                        throw new Error('too many release redirects');
                    target = checkedURL(res.headers.location, target);
                    continue;
                }
                throw new Error(`${target.hostname} returned HTTP ${status}`);
            }
            finally {
                res.destroy();
            }
        }
    }
    catch (err) {
        signal?.throwIfAborted();
        if (timer.aborted)
            throw new Error(`request timed out after ${timeoutMs}ms`);
        throw err;
    }
}
export function getText(url, maxBytes, timeoutMs, signal) {
    return get(url, timeoutMs, signal, async (response) => {
        const chunks = [];
        let length = 0;
        for await (const chunk of response) {
            length += chunk.length;
            if (length > maxBytes)
                throw new Error(`release response exceeds ${maxBytes} bytes`);
            chunks.push(chunk);
        }
        return Buffer.concat(chunks).toString('utf8');
    });
}
