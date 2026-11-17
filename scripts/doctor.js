import { loadKeys } from '../src/keys.js';
import { createClient } from '../src/google.js';

const cell = async (fn, count) => {
  try {
    return `ok (${count(await fn())})`;
  } catch (e) {
    return `${e?.reason || 'ERROR'}: ${e?.message || e}${e?.hint ? ` -> ${e.hint}` : ''}`;
  }
};

const { keys, warnings } = loadKeys();
for (const w of warnings) console.error(`warning: ${w}`);
if (!keys.length) {
  console.log('No keys found (set GOOGLE_INSIGHTS_KEYS_DIR or put service-account JSON files in ~/.secrets/google).');
} else {
  console.log('key | email | GSC | GA4 | GTM');
  for (const k of keys) {
    const c = createClient(k);
    const [gsc, ga4, gtm] = await Promise.all([
      cell(() => c.get('https://www.googleapis.com/webmasters/v3/sites'), (r) => (r.siteEntry || []).length),
      cell(() => c.get('https://analyticsadmin.googleapis.com/v1beta/accountSummaries'), (r) => (r.accountSummaries || []).length),
      cell(() => c.get('https://tagmanager.googleapis.com/tagmanager/v2/accounts'), (r) => (r.account || []).length),
    ]);
    console.log(`${k.name} | ${k.clientEmail} | ${gsc} | ${ga4} | ${gtm}`);
  }
}
process.exit(0);
