'use strict';

const { normalizeEntries } = require('./planner');

const STEP_MS = 15 * 60_000;
const DAY_RULES = new Set(['all', 'weekdays', 'weekend']);

function tariffNumber(value, label, min, max) {
    const parsed = value === undefined || value === null || value === '' ? 0 : Number(value);
    if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
        throw new Error(`${label} must be a number from ${min} to ${max}.`);
    }
    return parsed;
}

function quarterMinute(value, label) {
    const match = /^([01]\d|2[0-3]):(00|15|30|45)$/.exec(String(value || '').trim());
    if (!match) throw new Error(`${label} must be a quarter-hour time such as 17:00 or 05:45.`);
    return Number(match[1]) * 60 + Number(match[2]);
}

// Charges are net amounts in hundredths of the series currency per kWh (ct, p, øre, ...).
function tariffSettings(config) {
    const periods = config.gridPeriods === undefined || config.gridPeriods === null ? [] : config.gridPeriods;
    if (!Array.isArray(periods)) throw new Error('Grid-fee periods must be a list.');
    return {
        markupPercent: tariffNumber(config.markupPercent, 'Percentage markup', -100, 1000),
        supplierMarkup: tariffNumber(config.supplierMarkup, 'Supplier markup', -10_000, 10_000),
        levies: tariffNumber(config.levies, 'Levies and taxes', -10_000, 10_000),
        gridFee: tariffNumber(config.gridFee, 'Grid fee', -10_000, 10_000),
        vatPercent: tariffNumber(config.vatPercent, 'VAT', 0, 100),
        gridPeriods: periods.map((period, index) => {
            const label = `Grid-fee period ${index + 1}`;
            const days = period && period.days || 'all';
            if (!DAY_RULES.has(days)) throw new Error(`${label} has an unsupported day selection: ${days}.`);
            if (!period || period.gridFee === undefined || period.gridFee === null || period.gridFee === '') {
                throw new Error(`${label} needs a grid fee.`);
            }
            return {
                days,
                from: quarterMinute(period.from, `${label} start`),
                to: quarterMinute(period.to, `${label} end`),
                gridFee: tariffNumber(period.gridFee, `${label} fee`, -10_000, 10_000),
            };
        }),
    };
}

function localClock(timeZone) {
    const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    return (timestampMs) => {
        const parts = Object.fromEntries(formatter.formatToParts(new Date(timestampMs)).map((part) => [part.type, part.value]));
        return {
            weekend: parts.weekday === 'Sat' || parts.weekday === 'Sun',
            minute: Number(parts.hour) * 60 + Number(parts.minute),
        };
    };
}

// The first matching period wins. An end at or before the start wraps past midnight.
function gridFeeAt(settings, clock) {
    const period = settings.gridPeriods.find(({ days, from, to }) => {
        if (days === 'weekdays' && clock.weekend || days === 'weekend' && !clock.weekend) return false;
        return from < to ? from <= clock.minute && clock.minute < to : clock.minute >= from || clock.minute < to;
    });
    return period ? period.gridFee : settings.gridFee;
}

function tariffPrice(marketPrice, gridFee, settings) {
    const net = marketPrice * (1 + settings.markupPercent / 100)
        + (settings.supplierMarkup + settings.levies + gridFee) / 100;
    return Number((net * (1 + settings.vatPercent / 100)).toFixed(6));
}

function applyTariff(rawEntries, settings, timeZone) {
    const clockAt = localClock(timeZone);
    const result = [];
    for (const raw of rawEntries) {
        const [entry] = normalizeEntries([raw]);
        if (!entry || raw.value === null || raw.value === '') continue;
        // Split a longer entry where the grid fee changes inside it.
        let segment = null;
        for (let start = entry.start; start < entry.end; start += STEP_MS) {
            const end = Math.min(start + STEP_MS, entry.end);
            const gridFee = gridFeeAt(settings, clockAt(start));
            if (segment && segment.gridFee === gridFee) {
                segment.end = end;
            } else {
                segment = { start, end, gridFee };
                result.push({ raw, segment, marketValue: entry.value });
            }
        }
    }
    return result.map(({ raw, segment, marketValue }) => {
        const whole = segment.start === Date.parse(raw.start) && segment.end === Date.parse(raw.end);
        return {
            ...raw,
            start: whole ? raw.start : new Date(segment.start).toISOString(),
            end: whole ? raw.end : new Date(segment.end).toISOString(),
            value: tariffPrice(marketValue, segment.gridFee, settings),
            market_value: marketValue,
            grid_fee: segment.gridFee,
        };
    });
}

module.exports = { applyTariff, tariffPrice, tariffSettings };
