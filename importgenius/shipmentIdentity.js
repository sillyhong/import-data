'use strict';

const INVALID_ENTRY_ID = /^(?:0+(?:\.0+)?|false|null|undefined|none|unknown|n\/?a|-)$/i;
const ENTRY_ID_FIELDS = ['EntryId', 'EntryID', 'entryId', 'entry_id'];

function normalizeEntryId(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  if (!normalized || normalized.length > 256 || INVALID_ENTRY_ID.test(normalized) || /[\u0000-\u001f]/.test(normalized)) return null;
  return normalized;
}

function getShipmentEntryId(shipment) {
  for (const field of ENTRY_ID_FIELDS) {
    const entryId = normalizeEntryId(shipment?.[field]);
    if (entryId !== null) return entryId;
  }
  return null;
}

function omitInvalidEntryIds(shipment) {
  if (!shipment || typeof shipment !== 'object' || Array.isArray(shipment)) return shipment;
  const sanitized = { ...shipment };
  for (const field of ENTRY_ID_FIELDS) {
    if (Object.hasOwn(sanitized, field) && normalizeEntryId(sanitized[field]) === null) delete sanitized[field];
  }
  return sanitized;
}

module.exports = { normalizeEntryId, getShipmentEntryId, omitInvalidEntryIds };
