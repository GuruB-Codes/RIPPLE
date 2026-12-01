/**
 * EXPENSE TRACKER - GOOGLE APPS SCRIPT BACKEND
 *
 * Instructions:
 * 1. Open Google Sheets and create a new sheet named "Sheet1" (or rename accordingly).
 *    Set headers in Row 1: Date | Category | Amount | Type | Notes
 * 2. Go to Extensions > Apps Script.
 * 3. Delete any code there and paste this entire file.
 * 4. Click Save (disk icon).
 * 5. Click Deploy > New deployment.
 * 6. Select type: "Web app".
 * 7. Description: "Expense Tracker API v1"
 * 8. Execute as: "Me"
 * 9. Who has access: "Anyone"
 * 10. Click Deploy and authorize the script.
 * 11. Copy the Web App URL and paste it into app.js `SCRIPT_URL`.
 */

const SHEET_NAME = 'Sheet1'; // Transactions sheet
const ACCOUNTS_SHEET_NAME = 'Accounts'; // Central account database

/**
 * =========================================================================
 * ONE-CLICK PERMISSION AUTHORIZATION FUNCTION
 * =========================================================================
 * Because sending emails requires Google Mail permissions, you MUST run this
 * function ONCE directly inside the Apps Script editor to authorize it:
 *
 * 1. At the top of the Google Apps Script editor, select 'authorizeScript'
 *    from the function dropdown (next to 'Debug').
 * 2. Click the 'Run' button.
 * 3. A popup will say: "Authorization required". Click "Review permissions".
 * 4. Choose your Google Account.
 * 5. If you see "Google hasn't verified this app", click "Advanced" (bottom left)
 *    and click "Go to Untitled project (unsafe)" / "Go to RIPPLE (unsafe)".
 * 6. Click "Allow".
 * 7. Once authorized, all emails from RIPPLE will send immediately!
 * =========================================================================
 */
function authorizeScript() {
  Logger.log("Testing permissions for SpreadsheetApp and MailApp...");
  const quota = MailApp.getRemainingDailyQuota();
  Logger.log("✅ Success! MailApp is AUTHORIZED. Remaining daily email quota: " + quota);
}

/**
 * TEST FUNCTION TO VERIFY EMAIL DELIVERY TO YOURSELF
 * You can select 'testSendReportToSelf' and click 'Run' to verify that
 * email sending and PDF attachments are working properly.
 */
function testSendReportToSelf() {
  const userEmail = Session.getActiveUser().getEmail();
  Logger.log("Sending test financial report to: " + userEmail);
  const sheet = getSheet();
  const result = handleSendMonthlyReport({
    email: userEmail,
    month: '2026-08',
    monthLabel: 'August 2026'
  }, sheet);
  Logger.log("Result: " + result.getContent());
}

function getSheet() {
  return SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAME);
}

function parseSheetAmount(val) {
  if (typeof val === 'number') return isNaN(val) ? 0 : val;
  if (val === null || val === undefined || val === '') return 0;
  const cleaned = String(val).replace(/[^\d.-]/g, '');
  const num = parseFloat(cleaned);
  return isNaN(num) ? 0 : num;
}

function getAccountsSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(ACCOUNTS_SHEET_NAME);
  if (!sheet) sheet = ss.insertSheet(ACCOUNTS_SHEET_NAME);
  const headers = ['AccountID', 'AccountName', 'BankName', 'AccountType', 'OpeningBalance', 'CurrentBalance', 'Icon', 'Color', 'DisplayOrder', 'IsDefault'];
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(headers);
  } else if (sheet.getLastColumn() < headers.length) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  }
  return sheet;
}

function readAccounts() {
  const sheet = getAccountsSheet();
  const values = sheet.getDataRange().getValues();
  if (values.length <= 1) return [];
  const list = [];
  for (let i = 1; i < values.length; i++) {
    const row = values[i];
    const name = String(row[1] || '').trim();
    if (!name) continue;
    const openingBal = parseSheetAmount(row[4]);
    const hasCurrentBal = row[5] !== '' && row[5] !== null && row[5] !== undefined && !isNaN(parseSheetAmount(row[5]));
    const currentBal = hasCurrentBal ? parseSheetAmount(row[5]) : openingBal;
    list.push({
      id: String(row[0] || ('acc_' + list.length + 1)).trim(),
      name: name,
      bankName: String(row[2] || '').trim(),
      type: String(row[3] || 'bank').trim(),
      initialBalance: openingBal,
      currentBalance: currentBal,
      icon: String(row[6] || 'fa-building-columns').trim(),
      color: String(row[7] || '#4F46E5').trim(),
      order: Number(row[8]) || (list.length + 1),
      isDefault: row[9] === true || String(row[9]).trim().toLowerCase() === 'true'
    });
  }
  list.sort(function(a, b) { return (a.order || 999) - (b.order || 999); });
  return list;
}

function classifySheetTransaction(row, accountLookup) {
  const rawType = String(row[3] || '').trim().toLowerCase();
  const rawCategory = String(row[1] || '').trim().toLowerCase();
  const rawNotes = String(row[4] || '').trim().toLowerCase();
  const fromKey = String(row[5] || '').trim().toLowerCase();
  const toKey = String(row[6] || '').trim().toLowerCase();

  if (rawType === 'income' && rawCategory !== 'transfer') return 'Income';
  if (rawType === 'expense' && rawCategory !== 'transfer') return 'Expense';

  if (rawType === 'transfer' || rawCategory === 'transfer') {
    const isFromOwned = !!accountLookup[fromKey];
    const isToOwned = !!(toKey && accountLookup[toKey]);
    if (isFromOwned && isToOwned && fromKey !== toKey) return 'Self';
    if (rawType === 'income') return 'Income';
    if (rawType === 'expense') return 'Expense';
    if (isFromOwned && !isToOwned) return 'Expense';
    if (!isFromOwned && isToOwned) return 'Income';
    if (rawNotes.indexOf('debited') !== -1 || rawNotes.indexOf('paid to') !== -1 || rawNotes.indexOf('sent to') !== -1) return 'Expense';
    if (rawNotes.indexOf('credited') !== -1 || rawNotes.indexOf('received from') !== -1) return 'Income';
    if (rawNotes.indexOf('self transfer') !== -1 || rawNotes.indexOf('self') !== -1) return 'Self';
    if (isFromOwned) return 'Expense';
    if (isToOwned) return 'Income';
    return 'Expense';
  }

  return rawType === 'income' ? 'Income' : 'Expense';
}

function calculateAndSyncAccountBalances() {
  const accountsSheet = getAccountsSheet();
  const values = accountsSheet.getDataRange().getValues();
  if (values.length <= 1) return [];

  const accountsList = [];
  const accountLookup = {};
  const rowIndices = [];

  for (let i = 1; i < values.length; i++) {
    const row = values[i];
    const name = String(row[1] || '').trim();
    if (!name) continue;
    const openingBal = parseSheetAmount(row[4]);
    const accObj = {
      id: String(row[0] || ('acc_' + (accountsList.length + 1))).trim(),
      name: name,
      bankName: String(row[2] || '').trim(),
      type: String(row[3] || 'bank').trim(),
      initialBalance: openingBal,
      currentBalance: openingBal,
      icon: String(row[6] || 'fa-building-columns').trim(),
      color: String(row[7] || '#4F46E5').trim(),
      order: Number(row[8]) || (accountsList.length + 1),
      isDefault: row[9] === true || String(row[9]).trim().toLowerCase() === 'true',
      _sheetRow: i + 1,
      _storedCurrent: row[5]
    };
    accountsList.push(accObj);
    accountLookup[name.toLowerCase()] = accObj;
    rowIndices.push(i + 1);
  }

  if (accountsList.length === 0) return [];

  // Backward compatibility alias for legacy 'Bank Account' transactions
  if (!accountLookup['bank account']) {
    if (accountLookup['sbi bank']) accountLookup['bank account'] = accountLookup['sbi bank'];
    else if (accountLookup['sbi']) accountLookup['bank account'] = accountLookup['sbi'];
  }

  const txSheet = getSheet();
  if (txSheet && txSheet.getLastRow() > 1) {
    const txValues = txSheet.getDataRange().getValues();
    for (let r = 1; r < txValues.length; r++) {
      const txRow = txValues[r];
      const amt = parseSheetAmount(txRow[2]);
      if (!amt && txRow[2] !== 0) continue;

      const classification = classifySheetTransaction(txRow, accountLookup);
      const fromKey = String(txRow[5] || 'Cash').trim().toLowerCase();
      const toKey = String(txRow[6] || '').trim().toLowerCase();
      const fromAcc = accountLookup[fromKey];
      const toAcc = toKey ? accountLookup[toKey] : null;

      if (classification === 'Income') {
        if (toAcc) {
          toAcc.currentBalance += amt;
        } else if (fromAcc) {
          fromAcc.currentBalance += amt;
        }
      } else if (classification === 'Expense') {
        if (fromAcc) {
          fromAcc.currentBalance -= amt;
        }
      } else if (classification === 'Self') {
        if (fromAcc) {
          fromAcc.currentBalance -= amt;
        }
        if (toAcc) {
          toAcc.currentBalance += amt;
        }
      }
    }
  }

  // Round to 2 decimals and sync Column F (CurrentBalance) in Accounts sheet if any cell differs
  let needsUpdate = false;
  for (let j = 0; j < accountsList.length; j++) {
    const a = accountsList[j];
    a.currentBalance = Math.round(a.currentBalance * 100) / 100;
    const storedEmpty = a._storedCurrent === '' || a._storedCurrent === null || a._storedCurrent === undefined;
    if (storedEmpty || Math.abs(parseSheetAmount(a._storedCurrent) - a.currentBalance) > 0.001) {
      needsUpdate = true;
    }
  }

  if (needsUpdate) {
    accountsList.forEach(function(a) {
      accountsSheet.getRange(a._sheetRow, 6).setValue(a.currentBalance);
    });
  }

  const cleanList = accountsList.map(function(a) {
    return {
      id: a.id,
      name: a.name,
      bankName: a.bankName,
      type: a.type,
      initialBalance: a.initialBalance,
      currentBalance: a.currentBalance,
      icon: a.icon,
      color: a.color,
      order: a.order,
      isDefault: a.isDefault
    };
  });
  cleanList.sort(function(a, b) { return (a.order || 999) - (b.order || 999); });
  return cleanList;
}

function renameAccountInTransactions(oldName, newName) {
  const oldTrimmed = String(oldName || '').trim();
  const newTrimmed = String(newName || '').trim();
  if (!oldTrimmed || !newTrimmed || oldTrimmed === newTrimmed) return;

  const sheet = getSheet();
  if (!sheet || sheet.getLastRow() <= 1) return;
  const lastRow = sheet.getLastRow();
  const range = sheet.getRange(2, 6, lastRow - 1, 2); // Columns F (Account) and G (ToAccount)
  const values = range.getValues();
  let changed = false;

  for (let i = 0; i < values.length; i++) {
    if (String(values[i][0] || '').trim().toLowerCase() === oldTrimmed.toLowerCase()) {
      values[i][0] = newTrimmed;
      changed = true;
    }
    if (String(values[i][1] || '').trim().toLowerCase() === oldTrimmed.toLowerCase()) {
      values[i][1] = newTrimmed;
      changed = true;
    }
  }

  if (changed) {
    range.setValues(values);
  }
}

function saveAccounts(requestAccounts, renameInfo) {
  if (!Array.isArray(requestAccounts)) throw new Error('Accounts list is required');

  if (renameInfo && renameInfo.renamedFrom && renameInfo.renamedTo) {
    renameAccountInTransactions(renameInfo.renamedFrom, renameInfo.renamedTo);
  }

  const sheet = getAccountsSheet();
  const headers = ['AccountID', 'AccountName', 'BankName', 'AccountType', 'OpeningBalance', 'CurrentBalance', 'Icon', 'Color', 'DisplayOrder', 'IsDefault'];
  const rows = [headers];
  const seenNames = {};
  let defaultAssigned = false;

  requestAccounts.forEach(function(a, index) {
    const accName = String(a.name || '').trim();
    if (!accName) return;
    const nameKey = accName.toLowerCase();
    if (seenNames[nameKey]) return;
    seenNames[nameKey] = true;

    const openingBal = parseSheetAmount(a.initialBalance);
    const currentBal = (a.currentBalance !== undefined && a.currentBalance !== null && a.currentBalance !== '')
      ? parseSheetAmount(a.currentBalance)
      : openingBal;
    let isDef = a.isDefault === true || String(a.isDefault).trim().toLowerCase() === 'true';
    if (isDef && defaultAssigned) {
      isDef = false;
    }
    if (isDef) {
      defaultAssigned = true;
    }

    rows.push([
      String(a.id || ('acc_' + rows.length)).trim(),
      accName,
      String(a.bankName || '').trim(),
      String(a.type || 'bank').trim(),
      openingBal,
      currentBal,
      String(a.icon || 'fa-building-columns').trim(),
      String(a.color || '#4F46E5').trim(),
      Number(a.order) || rows.length,
      isDef
    ]);
  });

  sheet.clearContents();
  sheet.getRange(1, 1, rows.length, rows[0].length).setValues(rows);
  SpreadsheetApp.flush();
  return calculateAndSyncAccountBalances();
}

function setupSheet() {
  const sheet = getSheet();

  if (sheet.getLastRow() === 0) {
    sheet.appendRow([
      'Date',
      'Category',
      'Amount',
      'Type',
      'Notes',
      'Account',
      'ToAccount'
    ]);
  } else {
    // Check if headers need V2 upgrade (columns F and G for Account and ToAccount)
    const lastCol = sheet.getLastColumn();
    if (lastCol < 6) {
      sheet.getRange(1, 6).setValue('Account');
    }
    if (lastCol < 7) {
      sheet.getRange(1, 7).setValue('ToAccount');
    }
  }
}

function doGet() {
  setupSheet();
  const sheet = getSheet();
  const data = sheet.getDataRange().getValues();
  const syncedAccounts = calculateAndSyncAccountBalances();

  if (data.length <= 1) {
    return ContentService
      .createTextOutput(JSON.stringify({ status: 'success', data: [], accounts: syncedAccounts }))
      .setMimeType(ContentService.MimeType.JSON);
  }

  const transactions = [];

  for (let i = 1; i < data.length; i++) {
    let dateVal = data[i][0];
    if (dateVal instanceof Date) {
      dateVal = Utilities.formatDate(
        dateVal,
        Session.getScriptTimeZone(),
        "dd-MMM-yyyy"
      ).toLowerCase();
    }
    transactions.push({
      rowId: i + 1,
      Date: dateVal,
      Category: data[i][1],
      Amount: parseFloat(data[i][2]) || 0,
      Type: data[i][3],
      Notes: data[i][4] || '',
      Account: data[i][5] || 'Cash',
      ToAccount: data[i][6] || ''
    });
  }

  return ContentService
    .createTextOutput(JSON.stringify({
      status: 'success',
      data: transactions,
      accounts: syncedAccounts
    }))
    .setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  setupSheet();
  try {
    const sheet = getSheet();
    // Log incoming request data for debugging
    Logger.log('doPost received raw: ' + e.postData.contents);
    const requestData = JSON.parse(e.postData.contents);

    // SAVE ACCOUNTS: central account names, bank names, opening balances & calculated current balances in Google Sheets
    if (requestData.action === 'save_accounts') {
      const updatedAccounts = saveAccounts(requestData.accounts || [], {
        renamedFrom: requestData.renamedFrom,
        renamedTo: requestData.renamedTo
      });
      return ContentService.createTextOutput(JSON.stringify({
        status: 'success',
        message: 'Accounts saved',
        count: updatedAccounts.length,
        accounts: updatedAccounts
      }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    // DELETE
    if (requestData.action === 'delete') {
      const rowId = parseInt(requestData.rowId, 10);
      if (!rowId || rowId <= 1) {
        throw new Error('Invalid rowId');
      }
      sheet.deleteRow(rowId);
      SpreadsheetApp.flush();
      const updatedAccounts = calculateAndSyncAccountBalances();
      return ContentService
        .createTextOutput(JSON.stringify({
          status: 'success',
          message: 'Deleted',
          accounts: updatedAccounts
        }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    // SEND MONTHLY REPORT VIA EMAIL
    if (requestData.action === 'send_monthly_report') {
      return handleSendMonthlyReport(requestData, sheet);
    }

    // ADD OR UPDATE
    // Log parsed request data
    Logger.log('Parsed requestData: ' + JSON.stringify(requestData));
    const category = requestData.category || requestData.Category || '';
    const amount = parseFloat(requestData.amount || requestData.Amount || 0);
    const type = requestData.type || requestData.Type || 'Expense';
    const notes = requestData.notes || requestData.Notes || '';
    const account = requestData.account || requestData.Account || 'Cash';
    const toAccount = requestData.toAccount || requestData.ToAccount || '';

    // Transaction date handling: expect date in ISO format or already formatted
    const rawDate = requestData.date || requestData.Date || new Date();
    // Ensure date is in dd-MMM-yyyy format for the sheet
    const txDate = (function (d) {
      // If d is a Date object, format directly
      if (d instanceof Date) {
        return Utilities.formatDate(d, Session.getScriptTimeZone(), 'dd-MMM-yyyy');
      }
      // If d is a string, try parsing as ISO then format; if parsing fails, assume already formatted
      try {
        const parsed = new Date(d);
        if (!isNaN(parsed)) {
          return Utilities.formatDate(parsed, Session.getScriptTimeZone(), 'dd-MMM-yyyy');
        }
      } catch (e) { }
      // Return as‑is (presumed correctly formatted)
      return d;
    })(rawDate);

    // Always append every transaction as a separate, distinct record
    sheet.appendRow([txDate, category, amount, type, notes, account, toAccount]);
    SpreadsheetApp.flush();
    const newRowId = sheet.getLastRow();
    const updatedAccounts = calculateAndSyncAccountBalances();
    Logger.log('Appended new transaction row: ' + [txDate, category, amount, type, notes, account, toAccount]);

    return ContentService
      .createTextOutput(JSON.stringify({
        status: 'success',
        message: 'Saved',
        rowId: newRowId,
        accounts: updatedAccounts
      }))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (error) {
    return ContentService
      .createTextOutput(JSON.stringify({
        status: 'error',
        message: error.toString()
      }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

/**
 * Parses any date value into a standard JavaScript Date object
 */
function parseScriptDate(val) {
  if (!val) return null;
  if (val instanceof Date) return isNaN(val.getTime()) ? null : val;
  const s = String(val).trim();

  const monthMap = {
    jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2,
    apr: 3, april: 3, may: 4, jun: 5, june: 5, jul: 6, july: 6,
    aug: 7, august: 7, sep: 8, sept: 8, september: 8,
    oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11
  };

  const textMatch = s.match(/^(\d{1,2})[-/\s]([A-Za-z]+)[-/\s](\d{4})/);
  if (textMatch) {
    const day = parseInt(textMatch[1], 10);
    const mKey = textMatch[2].toLowerCase();
    const year = parseInt(textMatch[3], 10);
    if (monthMap[mKey] !== undefined) {
      return new Date(year, monthMap[mKey], day);
    }
  }

  const isoMatch = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (isoMatch) {
    return new Date(parseInt(isoMatch[1], 10), parseInt(isoMatch[2], 10) - 1, parseInt(isoMatch[3], 10));
  }

  const fallback = new Date(s);
  return isNaN(fallback.getTime()) ? null : fallback;
}

/**
 * Generates monthly financial summary, converts it to PDF, and emails it
 */
function handleSendMonthlyReport(requestData, sheet) {
  const recipientEmail = (requestData.email || '').trim();
  if (!recipientEmail || recipientEmail.indexOf('@') === -1) {
    throw new Error('A valid recipient email address is required.');
  }

  const monthStr = requestData.month || ''; // Format: YYYY-MM (e.g. '2026-08')
  let targetYear = null;
  let targetMonth = null;

  if (monthStr && monthStr.indexOf('-') !== -1) {
    const parts = monthStr.split('-');
    targetYear = parseInt(parts[0], 10);
    targetMonth = parseInt(parts[1], 10) - 1; // 0-indexed month
  } else {
    const now = new Date();
    targetYear = now.getFullYear();
    targetMonth = now.getMonth();
  }

  const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const monthLabel = requestData.monthLabel || (monthNames[targetMonth] + ' ' + targetYear);

  // Read transactions directly from Google Sheet
  const rows = sheet.getDataRange().getValues();
  const incomeList = [];
  const expenseList = [];
  let totalIncome = 0;
  let totalExpense = 0;
  const categoryTotals = {};
  const dailySpending = {};

  for (let i = 1; i < rows.length; i++) {
    const rDate = rows[i][0];
    const rCategory = String(rows[i][1] || '').trim();
    const rAmount = parseFloat(String(rows[i][2]).replace(/[^\d.-]/g, '')) || 0;
    const rType = String(rows[i][3] || '').trim();
    const rNotes = String(rows[i][4] || '').trim();

    const d = parseScriptDate(rDate);
    if (!d) continue;

    if (d.getFullYear() === targetYear && d.getMonth() === targetMonth) {
      const formattedDate = Utilities.formatDate(d, Session.getScriptTimeZone(), 'dd-MMM-yyyy');
      const item = {
        date: formattedDate,
        category: rCategory,
        amount: rAmount,
        notes: rNotes
      };

      if (rType.toLowerCase() === 'income') {
        totalIncome += rAmount;
        incomeList.push(item);
      } else if (rType.toLowerCase() === 'expense') {
        totalExpense += rAmount;
        expenseList.push(item);
        categoryTotals[rCategory] = (categoryTotals[rCategory] || 0) + rAmount;
        dailySpending[formattedDate] = (dailySpending[formattedDate] || 0) + rAmount;
      } else if (rType.toLowerCase() === 'transfer' || rCategory.toLowerCase() === 'transfer') {
        // Classify transfer if marked as 'transfer'
        const rAccount = String(rows[i][5] || '').trim();
        const rToAccount = String(rows[i][6] || '').trim();
        const notesLower = rNotes.toLowerCase();

        if (notesLower.includes('credited') || notesLower.includes('received from') || (!rAccount && rToAccount)) {
          totalIncome += rAmount;
          incomeList.push(item);
        } else if (notesLower.includes('debited') || notesLower.includes('paid to') || notesLower.includes('sent to') || (rAccount && !rToAccount)) {
          totalExpense += rAmount;
          expenseList.push(item);
          categoryTotals['Transfer'] = (categoryTotals['Transfer'] || 0) + rAmount;
          dailySpending[formattedDate] = (dailySpending[formattedDate] || 0) + rAmount;
        }
      }
    }
  }

  // Financial calculations
  const netSavings = totalIncome - totalExpense;
  const savingsRate = totalIncome > 0 ? ((netSavings / totalIncome) * 100).toFixed(2) : '0.00';
  const totalTxCount = incomeList.length + expenseList.length;

  // Category breakdown
  const categoryBreakdown = [];
  for (const cat in categoryTotals) {
    const amt = categoryTotals[cat];
    const pct = totalExpense > 0 ? ((amt / totalExpense) * 100).toFixed(1) : '0.0';
    categoryBreakdown.push({ category: cat, amount: amt, percentage: pct });
  }
  categoryBreakdown.sort(function(a, b) { return b.amount - a.amount; });

  // Spending insights
  let highestCategory = categoryBreakdown.length > 0 ? categoryBreakdown[0] : null;
  let highestExpense = null;
  for (let j = 0; j < expenseList.length; j++) {
    if (!highestExpense || expenseList[j].amount > highestExpense.amount) {
      highestExpense = expenseList[j];
    }
  }

  let peakDay = '-';
  let peakDayAmt = 0;
  for (const day in dailySpending) {
    if (dailySpending[day] > peakDayAmt) {
      peakDayAmt = dailySpending[day];
      peakDay = day;
    }
  }

  const daysInMonth = new Date(targetYear, targetMonth + 1, 0).getDate();
  const avgDailySpending = (totalExpense / daysInMonth).toFixed(2);
  const avgTxAmount = expenseList.length > 0 ? (totalExpense / expenseList.length).toFixed(2) : '0.00';

  // Build Executive HTML for PDF
  const pdfHtml = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <title>RIPPLE Financial Report - ${monthLabel}</title>
      <style>
        body { font-family: Helvetica, Arial, sans-serif; color: #1E293B; margin: 25px; line-height: 1.4; font-size: 11px; }
        .header { border-bottom: 2px solid #4F46E5; padding-bottom: 12px; margin-bottom: 20px; }
        .brand { font-size: 20px; font-weight: bold; color: #4F46E5; letter-spacing: 1px; }
        .title { font-size: 14px; font-weight: 600; color: #334155; margin-top: 2px; }
        .meta { font-size: 10px; color: #64748B; margin-top: 4px; }
        .summary-box { width: 100%; border-collapse: collapse; margin-bottom: 18px; }
        .summary-box td { width: 25%; padding: 10px; background: #F8FAFC; border: 1px solid #E2E8F0; text-align: center; }
        .stat-label { font-size: 9px; color: #64748B; text-transform: uppercase; font-weight: 600; }
        .stat-value { font-size: 15px; font-weight: bold; margin-top: 3px; }
        .income { color: #10B981; }
        .expense { color: #EF4444; }
        .savings { color: #6366F1; }
        .section-title { font-size: 12px; font-weight: bold; color: #1E293B; margin-top: 15px; margin-bottom: 8px; border-bottom: 1px solid #CBD5E1; padding-bottom: 4px; }
        table.data-table { width: 100%; border-collapse: collapse; margin-bottom: 15px; }
        table.data-table th { background-color: #F1F5F9; border: 1px solid #E2E8F0; padding: 6px 8px; font-size: 9px; text-align: left; text-transform: uppercase; color: #475569; }
        table.data-table td { border: 1px solid #E2E8F0; padding: 5px 8px; font-size: 10px; }
        .text-right { text-align: right; }
        .insights-box { background: #EEF2FF; border: 1px solid #C7D2FE; border-radius: 6px; padding: 10px; margin-bottom: 15px; }
        .insights-grid { width: 100%; border-collapse: collapse; }
        .insights-grid td { padding: 4px 6px; font-size: 10px; }
        .footer { margin-top: 25px; border-top: 1px solid #E2E8F0; padding-top: 8px; font-size: 9px; color: #94A3B8; text-align: center; }
      </style>
    </head>
    <body>
      <div class="header">
        <div class="brand">RIPPLE</div>
        <div class="title">Monthly Financial Report – ${monthLabel}</div>
        <div class="meta">Generated: ${Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'dd-MMM-yyyy HH:mm')} | Recipient: ${recipientEmail}</div>
      </div>

      <table class="summary-box">
        <tr>
          <td>
            <div class="stat-label">Total Income</div>
            <div class="stat-value income">₹${totalIncome.toLocaleString('en-IN')}</div>
            <div style="font-size:8px; color:#64748B;">${incomeList.length} transactions</div>
          </td>
          <td>
            <div class="stat-label">Total Expenses</div>
            <div class="stat-value expense">₹${totalExpense.toLocaleString('en-IN')}</div>
            <div style="font-size:8px; color:#64748B;">${expenseList.length} transactions</div>
          </td>
          <td>
            <div class="stat-label">Net Savings</div>
            <div class="stat-value savings">₹${netSavings.toLocaleString('en-IN')}</div>
            <div style="font-size:8px; color:#64748B;">Balance delta</div>
          </td>
          <td>
            <div class="stat-label">Savings Rate</div>
            <div class="stat-value savings">${savingsRate}%</div>
            <div style="font-size:8px; color:#64748B;">Total: ${totalTxCount} txs</div>
          </td>
        </tr>
      </table>

      <div class="section-title">Spending Insights</div>
      <div class="insights-box">
        <table class="insights-grid">
          <tr>
            <td><strong>Highest Spending Category:</strong> ${highestCategory ? highestCategory.category + ' (₹' + highestCategory.amount.toLocaleString('en-IN') + ' - ' + highestCategory.percentage + '%)' : 'None'}</td>
            <td><strong>Average Daily Spending:</strong> ₹${parseFloat(avgDailySpending).toLocaleString('en-IN')}</td>
          </tr>
          <tr>
            <td><strong>Highest Individual Expense:</strong> ${highestExpense ? highestExpense.category + ' (₹' + highestExpense.amount.toLocaleString('en-IN') + ' on ' + highestExpense.date + ')' : 'None'}</td>
            <td><strong>Average Transaction Size:</strong> ₹${parseFloat(avgTxAmount).toLocaleString('en-IN')}</td>
          </tr>
          <tr>
            <td><strong>Peak Spending Day:</strong> ${peakDay !== '-' ? peakDay + ' (₹' + peakDayAmt.toLocaleString('en-IN') + ')' : '-'}</td>
            <td><strong>Total Expense Transactions:</strong> ${expenseList.length}</td>
          </tr>
        </table>
      </div>

      <div class="section-title">Expense Category Breakdown</div>
      <table class="data-table">
        <thead>
          <tr>
            <th>Category</th>
            <th class="text-right">Amount</th>
            <th class="text-right">Percentage</th>
          </tr>
        </thead>
        <tbody>
          ${categoryBreakdown.map(function(c) {
            return '<tr><td>' + c.category + '</td><td class="text-right">₹' + c.amount.toLocaleString('en-IN') + '</td><td class="text-right">' + c.percentage + '%</td></tr>';
          }).join('')}
          ${categoryBreakdown.length === 0 ? '<tr><td colspan="3" style="text-align:center; color:#64748B;">No expenses recorded this month</td></tr>' : ''}
        </tbody>
      </table>

      <div class="section-title">Income Transactions (${incomeList.length})</div>
      <table class="data-table">
        <thead>
          <tr>
            <th>Date</th>
            <th>Category</th>
            <th>Notes</th>
            <th class="text-right">Amount</th>
          </tr>
        </thead>
        <tbody>
          ${incomeList.map(function(item) {
            return '<tr><td>' + item.date + '</td><td>' + item.category + '</td><td>' + (item.notes || '-') + '</td><td class="text-right income">+₹' + item.amount.toLocaleString('en-IN') + '</td></tr>';
          }).join('')}
          ${incomeList.length === 0 ? '<tr><td colspan="4" style="text-align:center; color:#64748B;">No income recorded this month</td></tr>' : ''}
        </tbody>
      </table>

      <div class="section-title">Expense Transactions (${expenseList.length})</div>
      <table class="data-table">
        <thead>
          <tr>
            <th>Date</th>
            <th>Category</th>
            <th>Notes</th>
            <th class="text-right">Amount</th>
          </tr>
        </thead>
        <tbody>
          ${expenseList.map(function(item) {
            return '<tr><td>' + item.date + '</td><td>' + item.category + '</td><td>' + (item.notes || '-') + '</td><td class="text-right expense">-₹' + item.amount.toLocaleString('en-IN') + '</td></tr>';
          }).join('')}
          ${expenseList.length === 0 ? '<tr><td colspan="4" style="text-align:center; color:#64748B;">No expenses recorded this month</td></tr>' : ''}
        </tbody>
      </table>

      <div class="footer">
        Generated by RIPPLE – Expense Tracker • Source of truth: Google Sheets • Keep tracking to grow your savings.
      </div>
    </body>
    </html>
  `;

  // Prepare PDF attachment (support either client-generated vector PDF or server HTML conversion)
  const attachments = [];
  const safeFilename = 'RIPPLE_Report_' + monthLabel.replace(/[^a-zA-Z0-9]/g, '_') + '.pdf';

  if (requestData.pdfBase64) {
    try {
      const decodedBytes = Utilities.base64Decode(requestData.pdfBase64);
      const pdfBlob = Utilities.newBlob(decodedBytes, 'application/pdf', safeFilename);
      attachments.push(pdfBlob);
      Logger.log('Successfully attached client-generated vector PDF.');
    } catch (base64Err) {
      Logger.log('Notice: Client PDF base64 decode failed, trying server-side conversion: ' + base64Err.toString());
    }
  }

  // If no client PDF was attached, attempt server-side HTML to PDF conversion
  if (attachments.length === 0) {
    try {
      const htmlBlob = Utilities.newBlob(pdfHtml, 'text/html', 'report.html');
      const pdfBlob = htmlBlob.getAs('application/pdf').setName(safeFilename);
      attachments.push(pdfBlob);
      Logger.log('Successfully generated and attached server-side PDF.');
    } catch (pdfConversionErr) {
      Logger.log('Notice: Server-side PDF conversion failed: ' + pdfConversionErr.toString());
      // The email will still be delivered with the rich HTML report in the body!
    }
  }

  // Friendly HTML email notification
  const emailNotificationHtml = `
    <div style="font-family: Arial, sans-serif; color: #1E293B; max-width: 600px; margin: auto; padding: 20px; border: 1px solid #E2E8F0; border-radius: 8px;">
      <h2 style="color: #4F46E5; margin-top: 0;">🌊 RIPPLE – Monthly Financial Report</h2>
      <p>Hello,</p>
      <p>Your RIPPLE monthly financial report for <strong>${monthLabel}</strong> has been generated${attachments.length > 0 ? ' and is attached to this email as a PDF document' : ''}.</p>
      
      <div style="background: #F8FAFC; border: 1px solid #E2E8F0; border-radius: 6px; padding: 15px; margin: 15px 0;">
        <h3 style="margin-top: 0; font-size: 14px; color: #475569; text-transform: uppercase;">Financial Summary</h3>
        <table style="width: 100%; border-collapse: collapse;">
          <tr>
            <td style="padding: 6px 0; color: #64748B;">Total Income:</td>
            <td style="padding: 6px 0; font-weight: bold; color: #10B981; text-align: right;">₹${totalIncome.toLocaleString('en-IN')}</td>
          </tr>
          <tr>
            <td style="padding: 6px 0; color: #64748B;">Total Expenses:</td>
            <td style="padding: 6px 0; font-weight: bold; color: #EF4444; text-align: right;">₹${totalExpense.toLocaleString('en-IN')}</td>
          </tr>
          <tr style="border-top: 1px solid #CBD5E1;">
            <td style="padding: 8px 0; font-weight: bold;">Net Savings:</td>
            <td style="padding: 8px 0; font-weight: bold; color: #6366F1; text-align: right;">₹${netSavings.toLocaleString('en-IN')}</td>
          </tr>
          <tr>
            <td style="padding: 4px 0; color: #64748B;">Savings Rate:</td>
            <td style="padding: 4px 0; font-weight: bold; color: #6366F1; text-align: right;">${savingsRate}%</td>
          </tr>
        </table>
      </div>

      <p style="font-size: 0.9em; color: #64748B;">${attachments.length > 0 ? 'Open the attached PDF to review your complete transaction breakdown, category distribution, and spending insights.' : 'Review your financial summary above.'}</p>
      <br>
      <p style="margin-bottom: 0;">Regards,<br><strong>RIPPLE Expense Tracker</strong></p>
    </div>
  `;

  // Send Email (attachments array will contain PDF if generated)
  const mailOptions = {
    to: recipientEmail,
    subject: 'RIPPLE Monthly Financial Report – ' + monthLabel,
    body: 'Hello,\n\nYour RIPPLE monthly financial report for ' + monthLabel + ' has been generated.\n\nTotal Income: ₹' + totalIncome.toLocaleString('en-IN') + '\nTotal Expenses: ₹' + totalExpense.toLocaleString('en-IN') + '\nNet Savings: ₹' + netSavings.toLocaleString('en-IN') + '\nSavings Rate: ' + savingsRate + '%\n\nRegards,\nRIPPLE Expense Tracker',
    htmlBody: emailNotificationHtml
  };

  if (attachments.length > 0) {
    mailOptions.attachments = attachments;
  }

  Logger.log('Sending email via MailApp to: ' + recipientEmail);
  MailApp.sendEmail(mailOptions);
  Logger.log('Email sent successfully to: ' + recipientEmail);

  return ContentService
    .createTextOutput(JSON.stringify({
      status: 'success',
      message: 'Monthly report sent successfully to ' + recipientEmail
    }))
    .setMimeType(ContentService.MimeType.JSON);
}
