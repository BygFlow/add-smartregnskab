import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import {receiveProOriginal,proInvoicePdf} from "../server/pro-sales-original";
import {createHash} from "node:crypto";
import test from "node:test";
import { and, eq } from "drizzle-orm";
import { accounts, companies, invoices, journalEntries, journalLines } from "@shared/schema";
import { db } from "../server/storage";
import { upsertAddConnectInvoice } from "../server/add-connect";

const companyId = 70_000_000 + randomInt(1_000_000);

function payload(status: string, netAmount = 100) {
  const vatAmount = netAmount * 0.25;
  return {
    sourceId: "pro-invoice:F-1",
    invoiceNumber: "F-1",
    customerSourceId: "pro-customer:42",
    customer: { sourceId: "pro-customer:42", name: "Kontrolleret testkunde" },
    issueDate: "2026-10-27",
    dueDate: "2026-11-10",
    status,
    netAmount,
    vatAmount,
    totalAmount: netAmount + vatAmount,
    vatRate: 25,
    lines: [{ description: "Rengøringsydelse", quantity: 1, unitPrice: netAmount, amount: netAmount, vatRate: 25 }],
  };
}

test("Pro sales originals stay tied to a single posted sale and create no journal entries",async()=>{
 for(const id of [companyId,companyId+1000001]){
  const other=id!==companyId;
  const cvr=other?"12345674":"78421000";
  const company=id;
  db.insert(companies).values({ id: company, name: "ADD Connect test", cvr }).onConflictDoNothing().run();
  const existingAccounts = db.select().from(accounts).where(eq(accounts.companyId, company)).all();
  if (!existingAccounts.length) {
    db.insert(accounts).values([
      { companyId:company, accountNumber: "1200", name: "Debitorer", type: "aktiv", vatCode: null, active: 1, createdAt: "2026-10-27T00:00:00.000Z" },
      { companyId:company, accountNumber: "2310", name: "Salgsmoms", type: "passiv", vatCode: "S25", active: 1, createdAt: "2026-10-27T00:00:00.000Z" },
      { companyId:company, accountNumber: "1000", name: "Omsætning", type: "indtaegt", vatCode: "S25", active: 1, createdAt: "2026-10-27T00:00:00.000Z" },
    ]).run();
  }


  const original=(creditNoteId:string|null,body="Test")=>{
    const pdf=Buffer.from("%PDF-1.4\n% "+body+" "+creditNoteId+"\n%%EOF");
    return {companyId:id,cvr,invoiceId:"F-1",invoiceNumber:"F-1",totalCents:12500,creditNoteId,
      checksum:createHash("sha256").update(pdf).digest("hex"),base64:pdf.toString("base64")};
  };
  await assert.rejects(receiveProOriginal(id,original(null)));
  const issued=upsertAddConnectInvoice(id,"smartdrift_pro",payload("sendt"));
  assert.throws(()=>upsertAddConnectInvoice(id,"smartdrift_pro",payload("betalt")));
  const count=()=>db.select().from(journalEntries).where(eq(journalEntries.companyId,id)).all().length;
  const before=count();
  const receipts=await Promise.all([receiveProOriginal(id,original(null)),receiveProOriginal(id,original(null))]);
  assert.equal(receipts[0].documentId,receipts[1].documentId);
  assert.notEqual(receipts[0].duplicate,receipts[1].duplicate);
  assert.notEqual((await receiveProOriginal(id,original("KN-1"))).documentId,receipts[0].documentId);
  for(const change of [{companyId:id+1},{totalCents:1},{cvr:"98765432"},{invoiceId:"F-2"},{checksum:"a".repeat(64)}]){
   await assert.rejects(receiveProOriginal(id,{...original(null),...change}));
  }
  await assert.rejects(receiveProOriginal(id,original(null,"changed")));
  const pdf=await proInvoicePdf(id,issued.invoice.id);
  assert.equal(pdf?.toString("base64"),original(null).base64);
  assert.equal(await proInvoicePdf(id+1,issued.invoice.id),null);
  assert.equal(count(),before);
 }
});
