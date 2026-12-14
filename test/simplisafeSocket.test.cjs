const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');

const { loadSimplisafe } = require('./helpers/load-simplisafe.cjs');

class FakeWebSocket extends EventEmitter {
    static CONNECTING = 0;

    constructor(url) {
        super();
        this.url = url;
        this.readyState = 1;
        this.sent = [];
    }

    send(data) {
        this.sent.push(data);
    }

    ping() {}

    terminate() {}
}

class FakeAuthManager extends EventEmitter {
    tokenType = 'Bearer';
    accessToken = 'token-123';

    isAuthenticated() {
        return true;
    }
}

function createLogger() {
    const fn = (...args) => fn.lines.push(args.join(' '));
    fn.lines = [];
    fn.error = () => {};
    fn.warn = () => {};
    fn.debug = () => {};
    return fn;
}

async function connect() {
    const { default: SimpliSafe3, EVENT_TYPES } = loadSimplisafe({
        requestImpl: async () => {
            throw new Error('should not be called');
        },
        WebSocketImpl: FakeWebSocket,
    });
    const log = createLogger();
    const ss = new SimpliSafe3(15000, new FakeAuthManager(), '/tmp', log, false);
    ss.userId = 99;
    ss.subId = 1725425;

    const emitted = [];
    for (const type of Object.values(EVENT_TYPES)) {
        ss.on(type, data => emitted.push({ type, data }));
    }

    await ss.startListening();
    return { ss, socket: ss.socket, emitted, log, EVENT_TYPES };
}

// ws delivers frames as Buffers
function receive(socket, message) {
    socket.emit('message', Buffer.from(JSON.stringify(message)));
}

test('socket identifies with the access token and user on open', async () => {
    const { socket } = await connect();

    socket.emit('open');

    assert.equal(socket.sent.length, 1);
    const identify = JSON.parse(socket.sent[0]);
    assert.equal(identify.type, 'com.simplisafe.connection.identify');
    assert.deepEqual(identify.data.auth, { schema: 'bearer', token: 'token-123' });
    assert.deepEqual(identify.data.join, ['uid:99']);
});

test('subscribed service message reports connection and starts heartbeat', async () => {
    const { ss, socket, log } = await connect();
    ss.nSocketConnectFailures = 3;

    receive(socket, { source: 'service', type: 'com.simplisafe.namespace.subscribed' });
    clearInterval(ss.socketHeartbeatIntervalID);

    assert.ok(log.lines.includes('SimpliSafe real time events connected.'));
    assert.equal(ss.nSocketConnectFailures, 0);
    assert.equal(ss.socketIsAlive, true);
});

test('activity events are routed by eventCid', async () => {
    const { socket, emitted, EVENT_TYPES } = await connect();
    const cases = [
        [1400, EVENT_TYPES.ALARM_DISARM],
        [1409, EVENT_TYPES.MOTION],
        [3491, EVENT_TYPES.HOME_ARM],
        [9407, EVENT_TYPES.AWAY_EXIT_DELAY],
        [1170, EVENT_TYPES.CAMERA_MOTION],
        [1458, EVENT_TYPES.DOORBELL],
        [9701, EVENT_TYPES.DOORLOCK_LOCKED],
    ];

    for (const [eventCid] of cases) {
        receive(socket, { source: 'messagequeue', data: { sid: 1725425, eventType: 'activity', eventCid } });
    }

    assert.deepEqual(emitted.map(e => e.type), cases.map(([, type]) => type));
    assert.equal(emitted[0].data.eventCid, 1400);
});

test('alarm events distinguish user-initiated tests', async () => {
    const { socket, emitted, EVENT_TYPES } = await connect();

    receive(socket, { source: 'messagequeue', data: { sid: 1725425, eventType: 'alarm', eventCid: 1601 } });
    receive(socket, { source: 'messagequeue', data: { sid: 1725425, eventType: 'alarm', eventCid: 1110 } });
    receive(socket, { source: 'messagequeue', data: { sid: 1725425, eventType: 'alarmCancel' } });

    assert.deepEqual(emitted.map(e => e.type), [
        EVENT_TYPES.USER_INITIATED_TEST,
        EVENT_TYPES.ALARM_TRIGGER,
        EVENT_TYPES.ALARM_OFF,
    ]);
});

test('events for other subscriptions are ignored, string sids still match', async () => {
    const { socket, emitted, EVENT_TYPES } = await connect();

    receive(socket, { source: 'messagequeue', data: { sid: 1, eventType: 'activity', eventCid: 1409 } });
    receive(socket, { source: 'messagequeue', data: { sid: '1725425', eventType: 'activity', eventCid: 1409 } });

    assert.deepEqual(emitted.map(e => e.type), [EVENT_TYPES.MOTION]);
});
