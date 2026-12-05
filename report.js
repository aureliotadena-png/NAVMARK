// NAVMARK report export: an .xlsx with the unit letterhead and logo (same layout as the admin export). Falls back to .csv if the Excel library could not load (offline).
const LETTERHEAD = ["PHILIPPINE NAVY", "HEADQUARTERS CYBER WARFARE FORCE, PN(P)", "Naval Base Heracleo Alano", "Sangley Point Cavite City"];
const saveBlob = (blob, name) => { const l = document.createElement("a"); l.href = URL.createObjectURL(blob); l.download = name; l.click(); setTimeout(() => URL.revokeObjectURL(l.href), 5000); };

// One report sheet: sheetName, title (shown on row 5), head[], rows[][], widths[], leftCols[] (1-based columns aligned left), numCols[] (1-based, formatted 0.00), boldCols[] (1-based)
function addReportSheet(wb, logoId, { sheetName, title = "", head, rows, widths, leftCols = [], numCols = [], boldCols = [] }) {
  let sn = sheetName, k = 2; while (wb.getWorksheet(sn)) sn = sheetName.slice(0, 27) + " (" + k++ + ")";   // two bays with the same name still get their own sheet
  const ws = wb.addWorksheet(sn, { views: [{ state: "frozen", ySplit: 6, showGridLines: false }], pageSetup: {
      paperSize: 1,   // Letter = short bond paper (8.5 x 11 in); landscape, all columns squeezed onto one page width, as many pages tall as needed
      orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0, horizontalCentered: true,
      margins: { left: 0.4, right: 0.4, top: 0.5, bottom: 0.6, header: 0.3, footer: 0.3 },
      printTitlesRow: "6:6"   // the table header repeats at the top of every printed page
    },
    headerFooter: { oddFooter: "&L&8NAVMARK&C&8Page &P of &N&R&8&D" } });
  ws.columns = widths.map(w => ({ width: w }));
  const LAST = head.length;

  // Letterhead: centred text across the sheet, logo at the upper left.
  const sizes = [18, 13, 11, 11], bold = [true, true, false, false];
  LETTERHEAD.forEach((text, i) => {
    const r = i + 1;
    ws.mergeCells(r, 1, r, LAST);
    const c = ws.getCell(r, 1);
    c.value = text;
    c.font = { name: "Arial", size: sizes[i], bold: bold[i], color: { argb: "FF0A2463" } };
    c.alignment = { horizontal: "center", vertical: "middle" };
    ws.getRow(r).height = i === 0 ? 28 : 21;
  });
  // Row 5: the report title (which bay / which report), so a printed sheet is clear on its own.
  ws.getRow(5).height = title ? 26 : 10;
  if (title) {
    ws.mergeCells(5, 1, 5, LAST);
    const t = ws.getCell(5, 1);
    t.value = title;
    t.font = { name: "Arial", size: 14, bold: true, color: { argb: "FF0A2463" } };
    t.alignment = { horizontal: "center", vertical: "middle" };
  }
  if (logoId !== null) ws.addImage(logoId, { tl: { col: 0.2, row: 0.15 }, ext: { width: 100, height: 100 } });

  // Table header (row 6) and data.
  const hr = ws.getRow(6); hr.values = head; hr.height = 24;
  const border = { top: { style: "thin" }, left: { style: "thin" }, bottom: { style: "thin" }, right: { style: "thin" } };
  hr.eachCell(c => {
    c.font = { name: "Arial", bold: true, color: { argb: "FFFFFFFF" } };
    c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0A2463" } };
    c.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
    c.border = border;
  });
  rows.forEach(r => {
    const row = ws.addRow(r);
    row.eachCell({ includeEmpty: true }, (c, col) => {
      c.font = { name: "Arial", size: 11, bold: boldCols.includes(col) };
      c.border = border;
      c.alignment = { horizontal: leftCols.includes(col) ? "left" : "center", vertical: "middle" };
      if (numCols.includes(col)) c.numFmt = "0.00";
    });
  });
  ws.eachRow({ includeEmpty: false }, (row, n) => { if (n > 6) row.height = 20; });
}

// Single report: exportReport({ sheetName, title, head, rows, widths, ..., fileBase })
// Several sheets in ONE file: exportReport({ sheets: [ {sheetName, title, head, rows, widths, ...}, ... ], fileBase })
async function exportReport(opts) {
  const sheets = opts.sheets || [opts], fileBase = opts.fileBase, stamp = new Date().toISOString().slice(0, 10);
  if (!window.ExcelJS) {
    const q = v => '"' + String(v).replace(/"/g, '""') + '"';
    const csv = sheets.flatMap((s, i) => [...(i ? [[], []] : []), ...LETTERHEAD.map(t => [t]), [s.title || s.sheetName], s.head, ...s.rows]).map(r => r.map(q).join(",")).join("\r\n");
    saveBlob(new Blob(["﻿" + csv], { type: "text/csv" }), `${fileBase}-${stamp}.csv`);
    return;
  }
  const wb = new ExcelJS.Workbook();
  const logoId = typeof LOGO_B64 !== "undefined" ? wb.addImage({ base64: LOGO_B64, extension: "png" }) : null;
  sheets.forEach(s => addReportSheet(wb, logoId, s));
  const buf = await wb.xlsx.writeBuffer();
  saveBlob(new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), `${fileBase}-${stamp}.xlsx`);
}
