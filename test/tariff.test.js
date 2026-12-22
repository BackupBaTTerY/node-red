'use strict';

const assert = require('node:assert/strict');
const { after, afterEach, before, test } = require('node:test');
const helper = require('node-red-node-test-helper');
const signalNode = require('../nodes/signal');
const tariffNode = require('../nodes/tariff');
const { applyTariff, tariffPrice, tariffSettings } = require('../lib/tariff');

const originalDateNow = Date.now;
const entry = (start, end, value) => ({ start, end, value, unit: 'EUR/kWh', source: 'day_ahead' });
const values = (entries, key = 'grid_fee') => entries.map((item) => item[key]);

before(() => new Promise((resolve) => helper.startServer(resolve)));
afterEach(() => { Date.now = originalDateNow; return helper.unload(); });
after(() => new Promise((resolve) => helper.stopServer(resolve)));

test('final price adds markups, levies, grid fee and VAT to the market price', () => {
    const settings = tariffSettings({ markupPercent: 10, supplierMarkup: '2', levies: 6, gridFee: 7, vatPercent: 19 });
    // (0.10 * 1.1 + 0.15) * 1.19
    assert.equal(tariffPrice(0.10, settings.gridFee, settings), 0.3094);
    // Negative market prices reduce the final price in the same way.
    assert.equal(tariffPrice(-0.10, settings.gridFee, settings), 0.0476);
    assert.equal(tariffPrice(0.123456, 0, tariffSettings({})), 0.123456);
});

test('grid-fee periods split hourly entries and use local time', () => {
    const settings = tariffSettings({ gridFee: 8, gridPeriods: [{ days: 'all', from: '17:15', to: '18:00', gridFee: 12 }] });
    // 16:00Z is 17:00 in Berlin in winter and 18:00 in summer.
    const winter = applyTariff([entry('2026-12-22T16:00:00Z', '2026-12-22T17:00:00Z', 0.1)], settings, 'Europe/Berlin');
    assert.deepEqual(values(winter), [8, 12]);
    assert.deepEqual(values(winter, 'start'), ['2026-12-22T16:00:00.000Z', '2026-12-22T16:15:00.000Z']);
    assert.deepEqual(values(winter, 'end'), ['2026-12-22T16:15:00.000Z', '2026-12-22T17:00:00.000Z']);
    assert.deepEqual(values(winter, 'market_value'), [0.1, 0.1]);
    const summer = applyTariff([entry('2026-07-22T16:00:00Z', '2026-07-22T17:00:00Z', 0.1)], settings, 'Europe/Berlin');
    assert.deepEqual(values(summer), [8]);
});

test('periods wrap past midnight, respect days and use the first match', () => {
    const settings = tariffSettings({
        gridFee: 8,
        gridPeriods: [
            { days: 'weekend', from: '00:00', to: '00:00', gridFee: 1 },
            { days: 'weekdays', from: '22:00', to: '06:00', gridFee: 3 },
            { days: 'all', from: '05:00', to: '07:00', gridFee: 12 },
        ],
    });
    const at = (start) => applyTariff([entry(start, new Date(Date.parse(start) + 900_000).toISOString(), 0.1)], settings, 'UTC')[0].grid_fee;
    assert.equal(at('2026-12-22T23:00:00Z'), 3); // Tuesday
    assert.equal(at('2026-12-22T05:30:00Z'), 3);
    assert.equal(at('2026-12-22T06:00:00Z'), 12);
    assert.equal(at('2026-12-22T12:00:00Z'), 8);
    assert.equal(at('2026-12-26T12:00:00Z'), 1); // Saturday
});

test('invalid tariff settings are rejected instead of being treated as zero', () => {
    assert.throws(() => tariffSettings({ gridFee: '7,46' }), /Grid fee must be a number/);
    assert.throws(() => tariffSettings({ gridPeriods: [{ from: '17:10', to: '18:00', gridFee: 1 }] }), /quarter-hour/);
    assert.throws(() => tariffSettings({ gridPeriods: [{ from: '17:00', to: '18:00', gridFee: '' }] }), /needs a grid fee/);
});

test('tariff node feeds the final price to the signal node and rejects retail input', async () => {
    Date.now = () => Date.parse('2026-12-22T12:05:00Z');
    await new Promise((resolve) => helper.load([tariffNode, signalNode], [
        { id: 'tariff', type: 'energypriceforecast-tariff', gridFee: 10, vatPercent: 0, timeZone: 'auto', wires: [['signal']] },
        { id: 'signal', type: 'energypriceforecast-signal', rule: 'price_above', threshold: 0.15, emitMode: 'every', wires: [['yes'], []] },
        { id: 'yes', type: 'helper' },
    ], resolve));
    const payload = {
        country: 'DE', unit: 'EUR/kWh', request: { price_mode: 'base' },
        entries: [entry('2026-12-22T12:00:00Z', '2026-12-22T12:15:00Z', 0.1)],
    };
    const received = new Promise((resolve) => helper.getNode('yes').once('input', resolve));
    helper.getNode('tariff').receive({ payload });
    const message = await received;
    assert.equal(message.energypriceforecast.signal.value, 0.2);
    assert.equal(message.energypriceforecast.currentMarketPrice, 0.1);
    assert.equal(message.payload.entries[0].value, 0.2);

    const failed = new Promise((resolve) => helper.getNode('tariff').once('call:error', (call) => resolve(call.args[0])));
    helper.getNode('tariff').receive({ payload: { ...payload, request: { price_mode: 'retail' } } });
    assert.match(String(await failed), /already contains charges/);
});
