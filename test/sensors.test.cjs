const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const { createRequire } = require('node:module');

const hap = createRequire(require.resolve('homebridge'))('@homebridge/hap-nodejs');
const WaterSensor = require('../dist/accessories/waterSensor').default;
const FreezeSensor = require('../dist/accessories/freezeSensor').default;
const MotionSensor = require('../dist/accessories/motionSensor').default;
const { EVENT_TYPES } = require('../dist/simplisafe');

const { Service, Characteristic: C } = hap;

async function createSensor(Sensor, serviceType, status = {}) {
    const errors = [];
    const log = () => {};
    log.error = (...args) => errors.push(args);

    const simplisafe = new EventEmitter();
    simplisafe.getSensors = async () => [{ serial: 'sensor-1', status, flags: { lowBattery: false } }];
    simplisafe.subscribeToSensor = (id, callback) => { simplisafe.poll = callback; };

    const api = { hap, platformAccessory: hap.Accessory };
    const accessory = new Sensor('Test', 'sensor-1', log, false, simplisafe, api).createAccessory();
    await new Promise(resolve => setImmediate(resolve)); // let the initial refresh finish

    const service = accessory.getService(serviceType);
    return { simplisafe, errors, value: type => service.getCharacteristic(type).value };
}

test('water sensor reports leaks and low battery', async () => {
    const { simplisafe, errors, value } = await createSensor(WaterSensor, Service.LeakSensor, { triggered: true });
    assert.equal(value(C.LeakDetected), C.LeakDetected.LEAK_DETECTED);

    simplisafe.poll({ status: { triggered: false }, flags: { lowBattery: true } });
    assert.equal(value(C.LeakDetected), C.LeakDetected.LEAK_NOT_DETECTED);
    assert.equal(value(C.StatusLowBattery), C.StatusLowBattery.BATTERY_LEVEL_LOW);
    assert.equal(errors.length, 0);
});

test('freeze sensor converts fahrenheit to celsius', async () => {
    const { simplisafe, errors, value } = await createSensor(FreezeSensor, Service.TemperatureSensor, { temperature: 50 });
    assert.equal(value(C.CurrentTemperature), 10);

    simplisafe.poll({ status: { temperature: 68 }, flags: {} });
    assert.equal(value(C.CurrentTemperature), 20);
    assert.equal(errors.length, 0);
});

test('motion sensor reacts to its own events and resets after 10 seconds', async (t) => {
    const { simplisafe, value } = await createSensor(MotionSensor, Service.MotionSensor);
    t.mock.timers.enable({ apis: ['setTimeout'] });

    simplisafe.emit(EVENT_TYPES.MOTION, { sensorSerial: 'other' });
    assert.equal(value(C.MotionDetected), false);

    simplisafe.emit(EVENT_TYPES.MOTION, { sensorSerial: 'sensor-1' });
    assert.equal(value(C.MotionDetected), true);

    t.mock.timers.tick(10000);
    assert.equal(value(C.MotionDetected), false);
});
