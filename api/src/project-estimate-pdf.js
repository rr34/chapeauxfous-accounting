import { PDFDocument, StandardFonts } from "pdf-lib";

function printable(text, font) {
  return Array.from(text ?? "", (character) => {
    if (/\s/u.test(character)) return " ";
    try { font.encodeText(character); return character; }
    catch { return "?"; }
  }).join("");
}

function wrap(text, font, size, width) {
  const lines = [];
  let line = "";
  for (const character of printable(text, font)) {
    if (font.widthOfTextAtSize(line + character, size) > width) {
      const space = line.lastIndexOf(" ");
      lines.push(space > 0 ? line.slice(0, space) : line);
      line = space > 0 ? line.slice(space + 1) : "";
    }
    line += character;
  }
  if (line.trim()) lines.push(line.trim());
  return lines;
}

export async function renderProjectEstimatePdf(estimateId, project, items) {
  const pdf = await PDFDocument.create();
  pdf.setTitle(`Estimate — ${project.project_name}`);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const form = pdf.getForm();
  const identity = form.createTextField("estimate_id");
  identity.setText(estimateId);
  identity.enableReadOnly();
  // The invisible field identifies the saved version when the PDF comes back.
  const money = new Intl.NumberFormat("en", { style: "currency", currency: project.currency, currencyDisplay: "code" });
  const divisor = 10 ** money.resolvedOptions().maximumFractionDigits;
  let page;
  let y;
  function nextPage() {
    page = pdf.addPage([612, 792]);
    page.drawText("Estimate", { x: 48, y: 738, size: 24, font: bold });
    page.drawText(`Page ${pdf.getPageCount()}`, { x: 510, y: 742, size: 10, font });
    y = 708;
  }
  function draw(lines, size, face = font) {
    for (const line of lines) {
      if (y < 60) nextPage();
      page.drawText(line, { x: 48, y, size, font: face });
      y -= size + 5;
    }
  }
  function note(name, label, height) {
    if (y < 70 + height) nextPage();
    draw([label], 10);
    const field = form.createTextField(name);
    field.enableMultiline();
    field.setMaxLength(2000);
    field.addToPage(page, { x: 48, y: y - height, width: 516, height, font, borderWidth: 1 });
    y -= height + 22;
  }
  nextPage();
  draw(wrap(project.project_name, bold, 15, 516), 15, bold);
  if (project.payer_name) draw(wrap(project.payer_name, font, 11, 516), 11);
  y -= 20;
  let total = 0;
  for (const [index, item] of items.entries()) {
    if (y < 190) nextPage();
    total += Number(item.amount_minor);
    draw([`${index + 1}.  ${printable(money.format(Number(item.amount_minor) / divisor), font)}`], 12, bold);
    draw(wrap(item.work_description, font, 11, 516), 11);
    if (item.quantity_millionths != null) {
      draw([printable(`${Number(item.quantity_millionths) / 1000000} × ${money.format(Number(item.unit_price_minor) / divisor)}`, font)], 10);
    }
    const label = form.createTextField(`label_${item.work_id}`);
    label.setText(item.work_description);
    label.enableReadOnly();
    note(`notes_${item.work_id}`, `Notes on item ${index + 1}`, 42);
  }
  if (y < 160) nextPage();
  draw([printable(`Estimate total  ${money.format(total / divisor)}`, bold)], 14, bold);
  note("overall_notes", "Overall comments", 62);
  return Buffer.from(await pdf.save());
}

export async function readProjectEstimateNotes(originalBytes, returnedBytes) {
  const original = (await PDFDocument.load(originalBytes, { updateMetadata: false })).getForm();
  const returned = (await PDFDocument.load(returnedBytes, { updateMetadata: false })).getForm();
  if (original.getTextField("estimate_id").getText() !== returned.getTextField("estimate_id").getText()) {
    throw new Error("The returned PDF belongs to a different estimate.");
  }
  return original.getFields().map((field) => field.getName())
    .filter((name) => name === "overall_notes" || name.startsWith("notes_"))
    .map((name) => {
      const workId = name === "overall_notes" ? null : name.slice("notes_".length);
      return {
        workId,
        label: workId ? original.getTextField(`label_${workId}`).getText() : "Overall comments",
        note: returned.getTextField(name).getText()?.trim().slice(0, 2000) ?? "",
      };
    }).filter(({ note }) => note);
}
