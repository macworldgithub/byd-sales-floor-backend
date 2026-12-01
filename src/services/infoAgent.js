const { fail } = require('./accountAccess');

const PRODUCTS = [
  'VEHICLE_AGE', 'EXTENDED_DATA', 'HIGH_PERFORMANCE_INFO',
  'REGISTRATION', 'STOLEN_INFO', 'WRITTEN_OFF_INFO',
];
const DEFAULT_BASE = 'https://api.infoagent.com.au';
const text = (value, length = 120) => typeof value === 'string' ? value.trim().slice(0, length) : '';
let tokenCache;

function endpoint(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Expected an HTTPS InfoAgent URL');
  }
  return url.toString().replace(/\/+$/, '');
}

function configuration() {
  const { INFOAGENT_CLIENT_ID: clientId, INFOAGENT_CLIENT_SECRET: clientSecret } = process.env;
  if (!clientId?.trim() || !clientSecret?.trim()) return null;
  try {
    const baseUrl = endpoint(process.env.INFOAGENT_BASE_URL || DEFAULT_BASE);
    const authUrl = endpoint(process.env.INFOAGENT_AUTH_URL || baseUrl + '/auth/v1/token/oauth');
    const requestedTimeout = Number(process.env.INFOAGENT_TIMEOUT_MS || 10000);
    const timeout = Number.isInteger(requestedTimeout) && requestedTimeout > 0 && requestedTimeout <= 30000 ? requestedTimeout : 10000;
    return { clientId, clientSecret, baseUrl, authUrl, timeout };
  } catch {
    return null;
  }
}

async function request(url, options, timeout, fetchImpl) {
  try {
    return await fetchImpl(url, { ...options, method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout) });
  } catch {
    fail(502, 'InfoAgent did not confirm the request.');
  }
}

async function json(response) {
  try { return await response.json(); }
  catch { fail(502, 'InfoAgent returned an invalid response.'); }
}

async function accessToken(config, fetchImpl) {
  const { clientId, clientSecret, authUrl, timeout } = config;
  const basic = Buffer.from(clientId + ':' + clientSecret).toString('base64');
  if (tokenCache?.authUrl === authUrl && tokenCache.basic === basic && tokenCache.expiresAt > Date.now()) {
    return tokenCache.token;
  }
  const response = await request(authUrl, {
    headers: { Authorization: 'Basic ' + basic, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: 'grant_type=client_credentials',
  }, timeout, fetchImpl);
  if (!response.ok) fail(502, 'InfoAgent authentication failed.');
  const data = await json(response);
  const token = data?.access_token || data?.token;
  if (typeof token !== 'string' || !token.trim()) fail(502, 'InfoAgent did not provide an access token.');
  const expiresIn = Number(data.expires_in ?? 3600);
  tokenCache = { authUrl, basic, token, expiresAt: Date.now() + Math.max(0, expiresIn * 1000 - 60000) };
  return token;
}

function normalize(vehicle, input) {
  const ident = vehicle.identification || {};
  const ext = vehicle.extendedData || {};
  const age = vehicle.vehicleAge || {};
  const rego = vehicle.registration;
  const stolen = vehicle.stolenInfo;
  const writtenOff = vehicle.writtenOffInfo;
  const isStolen = stolen?.isStolen === true || (Array.isArray(stolen?.incidents) && stolen.incidents.length > 0);
  const isWrittenOff = writtenOff?.isWrittenOff === true || (Array.isArray(writtenOff?.incidents) && writtenOff.incidents.length > 0);
  const status = text(rego?.status, 40).toUpperCase();
  const warnings = [];
  if (isStolen) warnings.push('Vehicle reported stolen.');
  if (isWrittenOff) warnings.push('Vehicle recorded on the Written-Off Vehicle Register.');
  if (/EXPIRED|UNREGISTERED/.test(status)) warnings.push('Vehicle registration is ' + status.toLowerCase() + '.');

  return {
    vin: text(ident.vin, 30).toUpperCase(),
    rego: text(ident.plate || input.plate, 20).toUpperCase().replace(/\s/g, ''),
    state: text(ident.state || input.state, 10).toUpperCase(),
    make: text(ext.makeDescription || ext.makeCode),
    model: text(ext.modelDescription || ext.modelCode),
    year: Number(age.yearOfManufacture) || null,
    colour: text(ext.colour, 100),
    bodyType: text(ext.bodyType),
    vehicleType: text(ext.vehicleType),
    engineNumber: text(ext.engineNumber),
    compliancePlate: text(age.compliancePlate),
    ...(status ? { registration: { status, expiryDate: text(rego.expiryDate, 32) || null } } : {}),
    ...(stolen || writtenOff ? { riskFlags: { isStolen, isWrittenOff } } : {}),
    warnings,
    source: 'InfoAgent NEVDIS',
  };
}

async function lookup(input, config, fetchImpl = fetch) {
  const token = await accessToken(config, fetchImpl);
  const response = await request(config.baseUrl + '/nevdis/v1/vehicle-report', {
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ ...input, products: PRODUCTS }),
  }, config.timeout, fetchImpl);
  if (response.status === 401 && tokenCache?.token === token) tokenCache = undefined;
  if (response.status === 404) fail(404, 'InfoAgent found no vehicle for those details.');
  if (!response.ok) fail(502, 'InfoAgent vehicle lookup failed.');
  const raw = await json(response);
  const result = raw?.result;
  const vehicle = result?.vehicles?.[0];
  if ([raw, result, vehicle].some(value => value?.sandbox || value?.simulated || /sandbox|simulat|fixture/i.test(text(value?.source)))) {
    fail(502, 'Live vehicle verification was not confirmed.');
  }
  if (result?.responseCode === 'VEHICLE_NOT_FOUND' || result?.responseCode === 'SUCCESS' && !vehicle) {
    fail(404, 'InfoAgent found no vehicle for those details.');
  }
  if (result?.responseCode !== 'SUCCESS') fail(502, 'InfoAgent did not confirm the vehicle lookup.');
  return normalize(vehicle, input);
}

module.exports = { configuration, lookup };
