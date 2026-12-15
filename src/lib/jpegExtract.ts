import https from 'https';

const SOI = Buffer.from([0xFF, 0xD8]);
const EOI = Buffer.from([0xFF, 0xD9]);

interface JpegExtractOptions {
    url: string;
    headers?: Record<string, string>;
    rejectUnauthorized?: boolean;
    timeout?: number;
}

export interface StatusError extends Error {
    statusCode?: number;
    statusMessage?: string;
}

/**
 * Fetch an MJPEG stream and resolve with the first complete JPEG frame.
 * Replaces the `jpeg-extract` package, which depended on the deprecated `request`.
 */
export default function jpegExtract({ url, headers = {}, rejectUnauthorized = true, timeout = 30000 }: JpegExtractOptions): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (err?: Error, img?: Buffer) => {
            if (settled) return;
            settled = true;
            req.destroy();
            if (err) reject(err);
            else resolve(img!);
        };

        const req = https.get(url, { headers, rejectUnauthorized, timeout }, res => {
            if (res.statusCode !== 200) {
                const err: StatusError = new Error(`Unexpected status code ${res.statusCode}`);
                err.statusCode = res.statusCode;
                err.statusMessage = res.statusMessage;
                res.resume();
                finish(err);
                return;
            }

            let buffer: Buffer = Buffer.alloc(0);
            let start = -1;

            res.on('data', chunk => {
                // only keep what's needed to find the frame boundaries
                buffer = Buffer.concat([buffer, chunk]);
                if (start === -1) {
                    start = buffer.indexOf(SOI);
                    if (start === -1) {
                        // keep the last byte in case SOI spans chunks
                        buffer = buffer.subarray(-1);
                        return;
                    }
                    buffer = buffer.subarray(start);
                    start = 0;
                }
                const end = buffer.indexOf(EOI, SOI.length);
                if (end !== -1) {
                    finish(undefined, Buffer.from(buffer.subarray(0, end + EOI.length)));
                }
            });

            res.on('end', () => finish(new Error('Stream ended before a complete JPEG frame was received')));
            res.on('error', err => finish(err));
        });

        req.on('timeout', () => finish(new Error('Snapshot request timed out')));
        req.on('error', err => finish(err));
    });
}
