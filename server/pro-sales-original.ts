import {createHash} from "node:crypto";
import {and,eq} from "drizzle-orm";
import {z} from "zod";
import {companies, invoices, journalEntries, platformSyncMappings, documentInbox, auditLogs} from "@shared/schema";
import {db} from "./storage";
import {saveFile,readFile,deleteFile} from "./files";

// Only attach a file to an existing Pro sale. Never create an invoice or a supplier voucher here.
export const proCapability = "smartdrift_pro.sales_originals.v1";
const ref = z.string().regex(/^[A-Za-z0-9._-]{1,80}$/);
const inputSchema = z.object({
  companyId:z.number().int().positive(), cvr:z.string().regex(/^\d{8}$/),
  invoiceId:ref, invoiceNumber:ref, creditNoteId:ref.nullable(),
  totalCents:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  checksum:z.string().regex(/^[a-f0-9]{64}$/), base64:z.string().min(8).max(5592408)
}).strict();
const sha = (b:Buffer)=>createHash("sha256").update(b).digest("hex");
function requireOne<T>(rows:T[]):T {
  if(rows.length!==1)throw Error("Uafklaret reference");
  return rows[0];
}
function link(companyId:number, data:z.infer<typeof inputSchema>){
  const company=db.select().from(companies).where(eq(companies.id,companyId)).get();
  if(companyId!==data.companyId||company?.cvr?.toUpperCase().replace(/\s/g,"").replace(/^DK/,"")!==data.cvr)throw Error("Forkert aftale");
  const map=requireOne(db.select().from(platformSyncMappings).where(and(
    eq(platformSyncMappings.companyId,companyId),eq(platformSyncMappings.sourcePlatform,"smartdrift_pro"),
    eq(platformSyncMappings.syncType,"invoice"),eq(platformSyncMappings.sourceId,"pro-invoice:"+data.invoiceId)
  )).limit(2).all());
  const bill=db.select().from(invoices).where(and(eq(invoices.companyId,companyId),eq(invoices.id,Number(map.targetId)))).get();
  if(!bill||bill.status==="kladde"||bill.invoiceNumber!==data.invoiceNumber||Math.round(100*bill.totalAmount)!==data.totalCents)throw Error("Afvigende faktura");
  const entry=requireOne(db.select().from(journalEntries).where(and(
    eq(journalEntries.companyId,companyId),eq(journalEntries.sourceType,"faktura"),eq(journalEntries.sourceId,bill.id),
    eq(journalEntries.status,"bogfoert")
  )).limit(2).all());
  return entry.id;
}
async function verifiedBytes(companyId:number,doc:typeof documentInbox.$inferSelect){
  if(doc.companyId!==companyId||doc.source!=="smartdrift_pro"||doc.status!=="arkiveret"||!doc.storage||
      !doc.storageKey?.startsWith(companyId+"/")||!/^\d+\/[a-zA-Z0-9_-]+\.pdf$/.test(doc.storageKey))throw Error("Ukendt filreference");
  const bytes=await readFile(doc.storage,doc.storageKey);
  if(sha(bytes)!==doc.contentHash)throw Error("Filkontrol fejlede");
  return bytes;
}
export async function receiveProOriginal(companyId:number, input:unknown){
  const data=inputSchema.parse(input);
  const bytes=Buffer.from(data.base64,"base64");
  if(bytes.length>4194304||bytes.toString("base64")!==data.base64||bytes.subarray(0,5).toString()!=="%PDF-"||sha(bytes)!==data.checksum)throw Error("Forkert PDF");
  const entry=link(companyId,data);
  const refId=data.creditNoteId?"pro-credit:"+data.creditNoteId:"pro-original:"+data.invoiceId;
  const fileName=(data.creditNoteId?"Kreditnota-"+data.creditNoteId+"-":"")+"Faktura-"+data.invoiceNumber+".pdf";
  function prior(){
    const rows=db.select().from(documentInbox).where(and(eq(documentInbox.companyId,companyId),
      eq(documentInbox.source,"smartdrift_pro"),eq(documentInbox.externalMessageId,refId))).limit(2).all();
    if(!rows.length)return;
    const doc=requireOne(rows);
    if(doc.postedJournalEntryId!==entry||doc.contentHash!==data.checksum||doc.fileName!==fileName)throw Error("Konflikt");
    return doc;
  }
  const receipt=async(doc:typeof documentInbox.$inferSelect,duplicate:boolean)=>{
    await verifiedBytes(companyId,doc);
    return {ok:true,companyId,invoiceId:data.invoiceId,invoiceNumber:data.invoiceNumber,creditNoteId:data.creditNoteId,
      checksum:data.checksum,documentId:doc.id,duplicate,archived:true};
  };
  const existing=prior();
  if(existing)return receipt(existing,true);
  const saved=await saveFile({companyId,fileName,mimeType:"application/pdf",buffer:bytes});
  let keep=false;
  try{
    if(sha(await readFile(saved.storage,saved.storageKey))!==data.checksum)throw Error("Filkontrol fejlede");
    const result=db.transaction(tx=>{
      if(link(companyId,data)!==entry)throw Error("Fakturaen er ændret");
      const concurrent=prior();
      if(concurrent)return {doc:concurrent,duplicate:true};
      if(tx.select().from(documentInbox).where(and(eq(documentInbox.companyId,companyId),eq(documentInbox.contentHash,data.checksum))).get())throw Error("Dokumentet findes allerede");
      const createdAt=new Date().toISOString();
      const doc=tx.insert(documentInbox).values({companyId,...saved,fileName,fileType:"application/pdf",
        source:"smartdrift_pro",externalMessageId:refId,contentHash:data.checksum,postedJournalEntryId:entry,
        status:"arkiveret",ocrStatus:"behandlet",invoiceNumber:data.creditNoteId||data.invoiceNumber,createdAt}).returning().get();
      tx.insert(auditLogs).values({companyId,userId:null,userEmail:"ADD Connect:smartdrift_pro",
        action:"pro_sales_original_archived",target:"document:"+doc.id,detail:JSON.stringify({refId,entry,checksum:data.checksum}),createdAt}).run();
      return {doc,duplicate:false};
    });
    keep=!result.duplicate;
    return await receipt(result.doc,result.duplicate);
  }finally{if(!keep)await deleteFile(saved.storage,saved.storageKey)}
}

// Preserve the issued customer copy. A damaged reference must never fall back to a newly rendered PDF.
export async function proInvoicePdf(companyId:number,invoiceId:number){
  const entries=db.select().from(journalEntries).where(and(eq(journalEntries.companyId,companyId),
    eq(journalEntries.sourceType,"faktura"),eq(journalEntries.sourceId,invoiceId))).all();
  const candidates=entries.flatMap(entry=>db.select().from(documentInbox).where(and(
    eq(documentInbox.companyId,companyId),eq(documentInbox.source,"smartdrift_pro"),
    eq(documentInbox.postedJournalEntryId,entry.id))).all().filter(d=>d.externalMessageId?.startsWith("pro-original:")));
  if(!candidates.length)return null;
  return verifiedBytes(companyId,requireOne(candidates));
}
