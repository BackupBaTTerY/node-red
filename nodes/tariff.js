'use strict';

const { timeZoneForMarket } = require('../lib/planner');
const { applyTariff, tariffSettings } = require('../lib/tariff');

module.exports = function registerTariffNode(RED) {
    function EnergyPriceForecastTariff(config) {
        RED.nodes.createNode(this, config);
        const node = this;

        node.on('input', (msg, send, done) => {
            send = send || ((message) => node.send(message));
            try {
                const settings = tariffSettings(config);
                const payload = msg && msg.payload && typeof msg.payload === 'object' ? msg.payload : {};
                if (!Array.isArray(payload.entries)) {
                    throw new Error('EPF tariff needs msg.payload.entries from an EPF prices node.');
                }
                const modes = [payload.request, payload.meta, payload.source].map((part) => part && part.price_mode);
                if (modes.includes('retail') || payload.tariff) {
                    throw new Error('The series already contains charges. Set EPF prices to market prices and use one EPF tariff node only.');
                }

                const metadata = msg.energypriceforecast && typeof msg.energypriceforecast === 'object'
                    ? msg.energypriceforecast
                    : {};
                const timeZone = timeZoneForMarket(payload.country || metadata.country, String(config.timeZone || 'auto').trim());
                const entries = applyTariff(payload.entries, settings, timeZone);
                if (!entries.length) throw new Error('The price series contains no usable entries.');

                const nowMs = Date.now();
                const current = entries.find((entry) => Date.parse(entry.start) <= nowMs && nowMs < Date.parse(entry.end)) || null;
                const unit = payload.unit || entries[0].unit || null;
                msg.payload = {
                    ...payload,
                    entries,
                    tariff: {
                        markupPercent: settings.markupPercent,
                        supplierMarkup: settings.supplierMarkup,
                        levies: settings.levies,
                        gridFee: settings.gridFee,
                        gridPeriods: config.gridPeriods || [],
                        vatPercent: settings.vatPercent,
                        timeZone,
                    },
                };
                msg.energypriceforecast = {
                    ...metadata,
                    entryCount: entries.length,
                    currentPrice: current ? current.value : null,
                    currentPriceUnit: unit,
                    currentPriceSource: current ? current.source || null : null,
                    currentMarketPrice: current ? current.market_value : null,
                    currentGridFee: current ? current.grid_fee : null,
                };
                msg.topic = 'energypriceforecast/tariff';
                node.status({
                    fill: 'green',
                    shape: 'dot',
                    text: current ? `now ${current.value.toFixed(4)} ${unit || ''}`.trim() : 'ok',
                });
                send(msg);
                if (done) done();
            } catch (error) {
                node.status({ fill: 'red', shape: 'ring', text: 'tariff not applied' });
                if (done) done(error); else node.error(error, msg);
            }
        });
    }

    RED.nodes.registerType('energypriceforecast-tariff', EnergyPriceForecastTariff);
};
