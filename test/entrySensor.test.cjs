const test = require('node:test');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');

const hap = createRequire(require.resolve('homebridge'))('@homebridge/hap-nodejs');
const EntrySensor = require('../dist/accessories/entrySensor').default;

const { Service, Characteristic: C } = hap;

function sensorFixture({ triggered = false, lowBattery = false, offline = false } = {}) {
    return { serial: 'entry-1', status: { triggered }, flags: { lowBattery, offline } };
}

async function createSensor(sensors = [sensorFixture()]) {
    const errors = [];
    const log = () => {};
    log.error = (...args) => errors.push(args);

    let poll;
    const simplisafe = {
        getSensors: async () => sensors,
        subscribeToSensor: (id, callback) => {
            assert.equal(id, 'entry-1');
            poll = callback;
        },
    };
    const api = { hap, platformAccessory: hap.Accessory };
    const device = new EntrySensor('Front Door', 'entry-1', log, false, simplisafe, api);
    const accessory = device.createAccessory();
    await new Promise(resolve => setImmediate(resolve)); // let the initial refresh finish

    const service = accessory.getService(Service.ContactSensor);
    return { device, accessory, simplisafe, errors, poll, value: type => service.getCharacteristic(type).value };
}

test('creates a contact sensor and reports its initial state', async () => {
    const { accessory, errors, value } = await createSensor([sensorFixture({ triggered: true, lowBattery: true })]);

    const info = accessory.getService(Service.AccessoryInformation);
    assert.equal(info.getCharacteristic(C.Model).value, 'Entry Sensor');
    assert.equal(info.getCharacteristic(C.SerialNumber).value, 'entry-1');
    assert.equal(value(C.ContactSensorState), C.ContactSensorState.CONTACT_NOT_DETECTED);
    assert.equal(value(C.StatusLowBattery), C.StatusLowBattery.BATTERY_LEVEL_LOW);
    assert.equal(errors.length, 0);
});

test('polled updates open and close the sensor', async () => {
    const { poll, value } = await createSensor();
    assert.equal(value(C.ContactSensorState), C.ContactSensorState.CONTACT_DETECTED);

    poll(sensorFixture({ triggered: true }));
    assert.equal(value(C.ContactSensorState), C.ContactSensorState.CONTACT_NOT_DETECTED);

    poll(sensorFixture());
    assert.equal(value(C.ContactSensorState), C.ContactSensorState.CONTACT_DETECTED);
});

test('getState returns the cached value unless a refresh is forced', async () => {
    const sensors = [sensorFixture()];
    const { device } = await createSensor(sensors);
    const getState = force => new Promise((resolve, reject) => {
        device.getState((err, state) => err ? reject(err) : resolve(state), force);
    });

    sensors[0] = sensorFixture({ triggered: true });
    assert.equal(await getState(), C.ContactSensorState.CONTACT_DETECTED);
    assert.equal(await getState(true), C.ContactSensorState.CONTACT_NOT_DETECTED);
});

test('getState returns an error while rate limited', async () => {
    const { device, simplisafe } = await createSensor();
    simplisafe.isBlocked = true;
    simplisafe.nextAttempt = Date.now() + 60000;

    await device.getState(err => assert.match(err.message, /rate limited/));
});

test('reachability follows the offline flag and missing sensors', async () => {
    const sensors = [sensorFixture()];
    const { device } = await createSensor(sensors);
    assert.equal(await device.updateReachability(), true);

    sensors[0] = sensorFixture({ offline: true });
    assert.equal(await device.updateReachability(), false);

    sensors.length = 0;
    assert.equal(await device.updateReachability(), false);
});
