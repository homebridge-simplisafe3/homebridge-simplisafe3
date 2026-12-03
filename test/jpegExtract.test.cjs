const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const https = require('node:https');

const jpegExtract = require('../dist/lib/jpegExtract').default;

function stubHttpsGet(t, { statusCode = 200, chunks = [], end = false }) {
    const calls = [];
    const req = new EventEmitter();
    req.destroyed = false;
    req.destroy = () => { req.destroyed = true; };

    t.mock.method(https, 'get', (url, options, onResponse) => {
        calls.push({ url, options });
        const res = new EventEmitter();
        res.statusCode = statusCode;
        res.statusMessage = statusCode === 200 ? 'OK' : 'Unauthorized';
        res.resume = () => {};
        setImmediate(() => {
            onResponse(res);
            for (const chunk of chunks) {
                if (req.destroyed) break;
                res.emit('data', Buffer.from(chunk));
            }
            if (end && !req.destroyed) res.emit('end');
        });
        return req;
    });

    return { calls, req };
}

test('resolves with the first complete frame, even when markers span chunks', async t => {
    const { calls, req } = stubHttpsGet(t, {
        chunks: [
            [0x00, 0x11, 0xFF],
            [0xD8, 0x01, 0x02, 0xFF],
            [0xD9, 0xFF, 0xD8, 0x03, 0xFF, 0xD9],
        ],
    });

    const img = await jpegExtract({ url: 'https://1.2.3.4/x', headers: { Authorization: 'Bearer t' }, rejectUnauthorized: false });

    assert.deepEqual([...img], [0xFF, 0xD8, 0x01, 0x02, 0xFF, 0xD9]);
    assert.equal(req.destroyed, true);
    assert.equal(calls[0].url, 'https://1.2.3.4/x');
    assert.equal(calls[0].options.rejectUnauthorized, false);
    assert.deepEqual(calls[0].options.headers, { Authorization: 'Bearer t' });
});

test('rejects with statusCode/statusMessage on a non-200 response', async t => {
    stubHttpsGet(t, { statusCode: 401 });

    await assert.rejects(jpegExtract({ url: 'https://1.2.3.4/x' }), err => {
        assert.equal(err.statusCode, 401);
        assert.equal(err.statusMessage, 'Unauthorized');
        return true;
    });
});

test('rejects when the stream ends without a full frame', async t => {
    stubHttpsGet(t, { chunks: [[0xFF, 0xD8, 0x01]], end: true });

    await assert.rejects(jpegExtract({ url: 'https://1.2.3.4/x' }), /before a complete JPEG frame/);
});
