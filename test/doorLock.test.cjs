const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const { createRequire } = require('node:module');

const hap = createRequire(require.resolve('homebridge'))('@homebridge/hap-nodejs');
const DoorLock = require('../dist/accessories/doorLock').default;
const UnreachableAccessory = require('../dist/accessories/unreachableAccessory').default;
const { EVENT_TYPES } = require('../dist/simplisafe');

const { Service, Characteristic: C } = hap;
const settle = () => new Promise(resolve => setImmediate(resolve));

async function createLock(status = { lockState: 1 }) {
    const errors = [];
    const log = () => {};
    log.error = (...args) => errors.push(args);

    const lock = { serial: 'lock-1', status, flags: { lowBattery: false, offline: false } };
    const commands = [];
    const simplisafe = new EventEmitter();
    simplisafe.getLocks = async () => [lock];
    simplisafe.setLockState = async (id, state) => { commands.push([id, state]); };
    simplisafe.subscribeToSensor = (id, callback) => { simplisafe.poll = callback; };

    const api = { hap, platformAccessory: hap.Accessory };
    const device = new DoorLock('Front Door', 'lock-1', log, false, simplisafe, api);
    const accessory = device.createAccessory();
    await settle(); // let the initial refresh finish

    const service = accessory.getService(Service.LockMechanism);
    return { device, accessory, simplisafe, lock, commands, errors, value: type => service.getCharacteristic(type).value };
}

test('reports locked, unlocked and jammed states', async () => {
    const locked = await createLock({ lockState: 1 });
    assert.equal(locked.value(C.LockCurrentState), C.LockCurrentState.SECURED);
    assert.equal(locked.value(C.LockTargetState), C.LockTargetState.SECURED);

    const unlocked = await createLock({ lockState: 2 });
    assert.equal(unlocked.value(C.LockCurrentState), C.LockCurrentState.UNSECURED);
    assert.equal(unlocked.value(C.LockTargetState), C.LockTargetState.UNSECURED);

    const jammed = await createLock({ lockState: 1, lockJamState: 1 });
    assert.equal(jammed.value(C.LockCurrentState), C.LockCurrentState.JAMMED);
    assert.equal(locked.errors.length + unlocked.errors.length + jammed.errors.length, 0);
});

test('HomeKit requests send the matching SimpliSafe command', async () => {
    const { device, commands, value } = await createLock();
    const setTarget = state => new Promise((resolve, reject) => {
        device.setTargetState(state, err => err ? reject(err) : resolve());
    });

    await setTarget(C.LockTargetState.UNSECURED);
    assert.equal(value(C.LockCurrentState), C.LockCurrentState.UNSECURED);
    await setTarget(C.LockTargetState.SECURED);
    assert.equal(value(C.LockCurrentState), C.LockCurrentState.SECURED);
    assert.deepEqual(commands, [['lock-1', 'unlock'], ['lock-1', 'lock']]);
});

test('a failed command reports an error and leaves the state alone', async () => {
    const { device, simplisafe, value } = await createLock();
    simplisafe.setLockState = async () => { throw new Error('nope'); };

    const err = await new Promise(resolve => device.setTargetState(C.LockTargetState.UNSECURED, resolve));
    assert.match(err.message, /nope/);
    assert.equal(value(C.LockCurrentState), C.LockCurrentState.SECURED);
});

test('real-time events update only the matching lock', async () => {
    const { simplisafe, lock, value } = await createLock();

    simplisafe.emit(EVENT_TYPES.DOORLOCK_UNLOCKED, { sensorSerial: 'other' });
    assert.equal(value(C.LockCurrentState), C.LockCurrentState.SECURED);

    simplisafe.emit(EVENT_TYPES.DOORLOCK_UNLOCKED, { sensorSerial: 'lock-1' });
    assert.equal(value(C.LockCurrentState), C.LockCurrentState.UNSECURED);

    simplisafe.emit(EVENT_TYPES.DOORLOCK_LOCKED, { sensorSerial: 'lock-1' });
    assert.equal(value(C.LockCurrentState), C.LockCurrentState.SECURED);

    lock.status = { lockState: 1, lockJamState: 1 };
    simplisafe.emit(EVENT_TYPES.DOORLOCK_ERROR, { sensorSerial: 'lock-1' });
    await settle();
    assert.equal(value(C.LockCurrentState), C.LockCurrentState.JAMMED);
});

test('polled updates refresh state and battery', async () => {
    const { simplisafe, value } = await createLock();
    simplisafe.poll({ serial: 'lock-1', status: { lockState: 2 }, flags: { lowBattery: true } });
    assert.equal(value(C.LockCurrentState), C.LockCurrentState.UNSECURED);
    assert.equal(value(C.StatusLowBattery), C.StatusLowBattery.BATTERY_LEVEL_LOW);
});

test('unreachable accessory fails reads and writes until cleared', async () => {
    const accessory = new hap.Accessory('Lock', hap.uuid.generate('lock-1'));
    const target = accessory.addService(Service.LockMechanism).getCharacteristic(C.LockTargetState);
    const unreachable = new UnreachableAccessory(accessory, { hap });

    for (const args of [['get'], ['set', 1]]) {
        const err = await new Promise(resolve => target.emit(...args, resolve));
        assert.match(err.message, /unreachable/);
    }

    unreachable.clearAccessory();
    assert.equal(target.listenerCount('get') + target.listenerCount('set'), 0);
});
