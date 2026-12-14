const https = require('https');
const fs = require('fs');
const path = require('path');

const envPath = path.join(__dirname, '..', '.env');
fs.readFileSync(envPath, 'utf8').split('\n').forEach(line => {
  const idx = line.indexOf('=');
  if (idx > 0) process.env[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
});

const INSTANCE_URL = process.env.SF_INSTANCE_URL;
const CLIENT_ID = process.env.SF_CLIENT_ID;
const CLIENT_SECRET = process.env.SF_CLIENT_SECRET;
const today = new Date().toISOString().slice(0, 10);

function sfHost() { return new URL(INSTANCE_URL).hostname; }
function requestJson(options, body) {
  return new Promise((resolve, reject) => {
    const req = https.request(options, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (res.statusCode >= 400 || parsed.error || parsed[0]?.errorCode) reject(new Error(JSON.stringify(parsed).slice(0, 1000)));
          else resolve(parsed);
        } catch (err) { reject(new Error(`Parse error: ${data.slice(0, 1000)}`)); }
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
async function getToken() {
  const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: CLIENT_ID, client_secret: CLIENT_SECRET }).toString();
  const result = await requestJson({ hostname: sfHost(), path: '/services/oauth2/token', method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) } }, body);
  return result.access_token;
}
async function sfQuery(token, soqlOrPath) {
  const queryPath = soqlOrPath.startsWith('/services/') ? soqlOrPath : '/services/data/v59.0/query?q=' + encodeURIComponent(soqlOrPath);
  return requestJson({ hostname: sfHost(), path: queryPath, headers: { Authorization: `Bearer ${token}` } });
}
async function sfQueryAll(token, soql) {
  const records = [];
  let result = await sfQuery(token, soql);
  records.push(...(result.records || []));
  while (!result.done && result.nextRecordsUrl) {
    result = await sfQuery(token, result.nextRecordsUrl);
    records.push(...(result.records || []));
  }
  return records;
}
const chunks = (arr, size) => Array.from({ length: Math.ceil(arr.length / size) }, (_, i) => arr.slice(i * size, i * size + size));
const quote = value => `'${String(value).replace(/'/g, "\\'")}'`;
const norm = value => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const money = value => Math.round((Number(value) || 0) * 100) / 100;
const dateOf = task => task.ActivityDate || String(task.CreatedDate || '').slice(0, 10);
const isPastOrToday = date => date && date <= today;

function taskKind(task) {
  const text = [task.Subject, task.Type, task.TaskSubtype, task.CallType, task.CallDisposition, task.Description].filter(Boolean).join(' ').toLowerCase();
  if (text.includes('email')) return 'email';
  if (text.includes('call') || text.includes('phone') || task.CallDurationInSeconds || task.Call_Duration_seconds__c) return 'phone';
  return 'other';
}
function isMigrationOpp(opp) {
  return /legacy\s*migration/i.test(String(opp.Type || '')) || /legacy\s*migration/i.test(String(opp.Name || ''));
}
function cleanOpp(opp) {
  return {
    id: opp.Id,
    name: opp.Name,
    type: opp.Type || '',
    stage: opp.StageName || 'Unknown',
    isWon: !!opp.IsWon,
    isClosed: !!opp.IsClosed,
    amount: money(opp.Renewal_Amount__c || opp.Amount),
    createdDate: opp.CreatedDate,
    closeDate: opp.CloseDate || '',
    owner: opp.Owner?.Name || ''
  };
}

function loadMasterAccounts() {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(__dirname, 'master-data.json'), 'utf8'));
    return new Map((data.accounts || []).map(account => [account.id, account]));
  } catch { return new Map(); }
}

function loadContrastRows() {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(__dirname, 'webinar-data.json'), 'utf8'));
    const rows = [];
    for (const event of Object.values(data.events || {})) {
      for (const row of event.registrants || []) {
        if (!row.email || row.email.toLowerCase().endsWith('@rev.io')) continue;
        rows.push({ ...row, eventKey: event.key, eventTitle: event.title, eventDate: event.eventDate || row.registrationDate || '' });
      }
    }
    return { generatedAt: data.generatedAt || null, rows };
  } catch { return { generatedAt: null, rows: [] }; }
}

async function main() {
  console.log('Authenticating with Salesforce...');
  const token = await getToken();
  console.log('Fetching Salesforce Unleashed accounts...');
  const accounts = await sfQueryAll(token, `
    SELECT Id, Name, Type, TigerPaw_Account_Status__c, Tigerpaw_Vertical__c,
           Tigerpaw_Owner__c, Contract_End_Date__c, Amount__c, Owner.Name
    FROM Account
    WHERE TigerPaw_Account_Status__c LIKE '%Unleashed%'
      AND (Type = null OR Type != 'Churn')
    ORDER BY Name
  `);
  // Keep churned clients out even if the org uses a churn value in PSA status
  // instead of Account Type.
  const activeAccounts = accounts.filter(account => !/churn/i.test(`${account.Type || ''} ${account.TigerPaw_Account_Status__c || ''}`));
  const accountIds = activeAccounts.map(account => account.Id);
  const accountById = new Map(activeAccounts.map(account => [account.Id, account]));
  const masterById = loadMasterAccounts();

  let contacts = [];
  for (const ids of chunks(accountIds, 200)) {
    contacts.push(...await sfQueryAll(token, `
      SELECT Id, AccountId, Name, Email, Title, LastActivityDate
      FROM Contact WHERE AccountId IN (${ids.map(quote).join(',')})
    `));
  }
  const contactById = new Map(contacts.map(contact => [contact.Id, contact]));
  const contactAccount = new Map(contacts.map(contact => [contact.Id, contact.AccountId]));

  let tasks = [];
  for (const ids of chunks(accountIds, 200)) {
    tasks.push(...await sfQueryAll(token, `
      SELECT Id, WhatId, WhoId, Subject, Type, TaskSubtype, ActivityDate, CreatedDate,
             CallType, CallDisposition, CallDurationInSeconds, Call_Duration_seconds__c, Description
      FROM Task WHERE WhatId IN (${ids.map(quote).join(',')})
    `));
  }
  for (const ids of chunks([...contactById.keys()], 200)) {
    tasks.push(...await sfQueryAll(token, `
      SELECT Id, WhatId, WhoId, Subject, Type, TaskSubtype, ActivityDate, CreatedDate,
             CallType, CallDisposition, CallDurationInSeconds, Call_Duration_seconds__c, Description
      FROM Task WHERE WhoId IN (${ids.map(quote).join(',')})
    `));
  }
  const seenTasks = new Set();
  tasks = tasks.filter(task => !seenTasks.has(task.Id) && seenTasks.add(task.Id));

  let opportunities = [];
  for (const ids of chunks(accountIds, 200)) {
    opportunities.push(...await sfQueryAll(token, `
      SELECT Id, Name, Type, StageName, Amount, Renewal_Amount__c, AccountId,
             Owner.Name, CreatedDate, CloseDate, IsClosed, IsWon
      FROM Opportunity
      WHERE AccountId IN (${ids.map(quote).join(',')})
        AND (Type = 'Legacy Migration' OR Name LIKE '%Legacy Migration%')
      ORDER BY CreatedDate DESC
    `));
  }

  const contrast = loadContrastRows();
  const attendeeByEmail = new Map();
  for (const row of contrast.rows) {
    const email = String(row.email || '').trim().toLowerCase();
    if (!email) continue;
    const existing = attendeeByEmail.get(email) || { email, name: row.name, company: row.company, events: [] };
    if (!existing.events.some(event => event.key === row.eventKey)) existing.events.push({ key: row.eventKey, title: row.eventTitle, date: row.eventDate, registrationDate: row.registrationDate });
    attendeeByEmail.set(email, existing);
  }

  const oppRows = opportunities.filter(isMigrationOpp).map(cleanOpp);
  const oppsByAccount = new Map();
  for (const opp of opportunities.filter(isMigrationOpp)) {
    const row = cleanOpp(opp);
    if (!oppsByAccount.has(opp.AccountId)) oppsByAccount.set(opp.AccountId, []);
    oppsByAccount.get(opp.AccountId).push(row);
  }

  const taskByAccount = new Map(accountIds.map(id => [id, { email: 0, phone: 0, other: 0, lastOutreachDate: '', lastOutreachType: '', lastActivityDate: '' }]));
  for (const task of tasks) {
    const accountId = accountById.has(task.WhatId) ? task.WhatId : contactAccount.get(task.WhoId);
    if (!accountId) continue;
    const date = dateOf(task);
    if (!isPastOrToday(date)) continue;
    const kind = taskKind(task);
    const summary = taskByAccount.get(accountId);
    summary[kind]++;
    if (date > summary.lastActivityDate) summary.lastActivityDate = date;
    if ((kind === 'email' || kind === 'phone') && (date > summary.lastOutreachDate || (date === summary.lastOutreachDate && kind === 'phone'))) {
      summary.lastOutreachDate = date;
      summary.lastOutreachType = kind;
    }
  }

  const outputAccounts = activeAccounts.map(account => {
    const accountContacts = contacts.filter(contact => contact.AccountId === account.Id);
    const webinarContacts = accountContacts.map(contact => {
      const attendee = attendeeByEmail.get(String(contact.Email || '').trim().toLowerCase());
      return attendee ? { contactId: contact.Id, name: contact.Name, email: contact.Email, events: attendee.events } : null;
    }).filter(Boolean);
    const oppRowsForAccount = oppsByAccount.get(account.Id) || [];
    const won = oppRowsForAccount.filter(opp => opp.isWon).sort((a, b) => String(b.closeDate).localeCompare(String(a.closeDate)));
    const activity = taskByAccount.get(account.Id);
    const master = masterById.get(account.Id) || {};
    let migrationCategory = 'No Legacy Migration Opp';
    if (won.length) migrationCategory = 'Migrated';
    else if (oppRowsForAccount.some(opp => !opp.isClosed)) migrationCategory = 'Open Legacy Migration Opp';
    else if (oppRowsForAccount.length) migrationCategory = 'Legacy Migration Opp - Not Won';
    return {
      id: account.Id,
      name: account.Name,
      psaAccountStatus: account.TigerPaw_Account_Status__c || '',
      webMigrationStatus: master.webMigrationStatus || 'Blank',
      webMigrationDetails: master.webMigrationDetails || '',
      type: account.Type || '',
      vertical: account.Tigerpaw_Vertical__c || '',
      owner: account.Owner?.Name || account.Tigerpaw_Owner__c || '',
      contractEndDate: account.Contract_End_Date__c || '',
      salesforceMrr: account.Amount__c == null ? null : money(account.Amount__c),
      lastLoginDate: master.lastLoginDate || '',
      contactCount: accountContacts.length,
      contactsWithEmail: accountContacts.filter(contact => contact.Email).length,
      webinarContactCount: webinarContacts.length,
      webinarContacts,
      migrationCategory,
      migrated: migrationCategory === 'Migrated',
      legacyMigrationOppCount: oppRowsForAccount.length,
      wonLegacyMigrationOppCount: won.length,
      latestWonDate: won[0]?.closeDate || '',
      legacyMigrationOpps: oppRowsForAccount,
      emailOutreachCount: activity.email,
      phoneOutreachCount: activity.phone,
      otherActivityCount: activity.other,
      lastOutreachDate: activity.lastOutreachDate,
      lastOutreachType: activity.lastOutreachType,
      lastActivityDate: activity.lastActivityDate
    };
  });

  const counts = outputAccounts.reduce((result, account) => {
    result[account.migrationCategory] = (result[account.migrationCategory] || 0) + 1;
    return result;
  }, {});
  const output = {
    generatedAt: new Date().toISOString(),
    source: {
      accountFilter: "Salesforce Account.TigerPaw_Account_Status__c LIKE '%Unleashed%' AND Account.Type != 'Churn' AND Account.TigerPaw_Account_Status__c does not contain 'Churn'",
      migrationOppFilter: "Opportunity Type = 'Legacy Migration' OR Opportunity Name contains 'Legacy Migration'; Migrated = Closed Won",
      contrastGeneratedAt: contrast.generatedAt,
      contrastDefinition: 'Contact email matched to the current Contrast migration-webinar export in webinar-data.json. This is event participation/registration data; join-duration attendance is not available in the current export.'
    },
    totals: {
      accounts: outputAccounts.length,
      migrated: outputAccounts.filter(account => account.migrated).length,
      withOpenMigrationOpp: outputAccounts.filter(account => account.migrationCategory === 'Open Legacy Migration Opp').length,
      withAnyMigrationOpp: outputAccounts.filter(account => account.legacyMigrationOppCount).length,
      noMigrationOpp: outputAccounts.filter(account => account.migrationCategory === 'No Legacy Migration Opp').length,
      contacts: outputAccounts.reduce((sum, account) => sum + account.contactCount, 0),
      webinarContacts: outputAccounts.reduce((sum, account) => sum + account.webinarContactCount, 0),
      salesforceMrr: money(outputAccounts.reduce((sum, account) => sum + (account.salesforceMrr || 0), 0)),
      accountsWithWebinarContacts: outputAccounts.filter(account => account.webinarContactCount).length,
      accountsWithRecentOutreach: outputAccounts.filter(account => account.lastOutreachDate).length,
      migrationCategories: counts
    },
    accounts: outputAccounts
  };
  fs.writeFileSync(path.join(__dirname, 'unleashed-data.json'), JSON.stringify(output, null, 2));
  console.log(JSON.stringify({ generatedAt: output.generatedAt, totals: output.totals }, null, 2));
}
main().catch(error => { console.error(error); process.exit(1); });
