import { useState, useEffect, useCallback } from "react";
import {
  doc, collection, onSnapshot, setDoc, getDoc,
  getDocs, serverTimestamp, query, orderBy, where, deleteDoc,
} from "firebase/firestore";
import { db, auth, SECURE, storeEmail, roleEmail, MIN_PIN, createStoreAccount, genPin } from "./firebase.js";
import { onAuthStateChanged, signInWithEmailAndPassword, signOut } from "firebase/auth";

const VI = {
  blush:     "#F2B5C0",
  terra:     "#B5706A",
  cream:     "#F5EDE8",
  carvao:    "#2C2020",
  gold:      "#C9A84C",
  bg:        "#FAF5F2",
  surface:   "#FFFFFF",
  surfaceAlt:"#FDF0EC",
  border:    "#EDD9D3",
  muted:     "#9E7E78",
  green:     "#2D7A4F",
  greenBg:   "#E8F5EE",
  red:       "#B83232",
  redBg:     "#FBEEEE",
  yellow:    "#A07820",
  yellowBg:  "#FDF6E3",
};

const MAIN_OUTCOMES = [
  { id:"venda",      label:"Venda Realizada", isSale:true,  color:"#2D7A4F" },
  { id:"troca",      label:"Troca Realizada", isSale:true,  color:"#2563eb" },
  { id:"nao_vendeu", label:"Não Vendeu",      isSale:false, color:"#B83232" },
];
const SUB_OUTCOMES = [
  { id:"reservou",    label:"Reservou para outro dia", detail:false },
  { id:"preco",       label:"Preço Elevado",           detail:false },
  { id:"sem_peca",    label:"Não tinha a peça",        detail:false },
  { id:"sem_tamanho", label:"Não tinha o tamanho",     detail:false },
  { id:"sem_cor",     label:"Não tinha a cor",         detail:false },
  { id:"olhando",     label:"Estava só olhando",       detail:false },
  { id:"outro",       label:"Outro Motivo",            detail:true, detailLabel:"Especifique" },
];

const fmtTime  = iso => iso ? new Date(iso).toLocaleTimeString("pt-BR",{hour:"2-digit",minute:"2-digit"}) : "—";
const fmtDate  = d   => d.toLocaleDateString("pt-BR",{weekday:"long",day:"numeric",month:"long"});
const fmtClock = d   => d.toLocaleTimeString("pt-BR",{hour:"2-digit",minute:"2-digit"});
const fmtShort = iso => iso ? new Date(iso).toLocaleDateString("pt-BR",{day:"2-digit",month:"2-digit",year:"numeric"}) : "—";
const uid      = ()  => Date.now().toString(36)+Math.random().toString(36).slice(2,6);
const cap      = s   => s.charAt(0).toUpperCase()+s.slice(1);
const ini      = n   => n.trim().split(" ").map(w=>w[0]).slice(0,2).join("").toUpperCase();

const storeRef   = id => doc(db,"stores",id);
const storePublicRef = id => doc(db,"storesPublic",id);
const userRef    = id => doc(db,"users",id);
const sessionRef = id => doc(db,"sessions",id);
const adminRef   = ()  => doc(db,"config","admin");
const supervisaoRef = () => doc(db,"config","supervisao");
const logisticaConfigRef = () => doc(db,"config","logistica");
const historyCol = id => collection(db,"history",id,"days");
const histDayRef = (s,d) => doc(db,"history",s,"days",d);
const demandsRef = id => doc(db,"demands",id);
const reservationsCol = () => collection(db,"reservations");
const reservationRef = id => doc(db,"reservations",id);
const customerRef = phone => doc(db,"customers",phone);

// ──────────────────────────────────────────
// Integração Google Planilhas (Apps Script "App da Web")
// URLs e token vêm de variáveis de ambiente (VITE_WEBHOOK_RESERVAS,
// VITE_WEBHOOK_SEM_TAMANHO, VITE_WEBHOOK_TOKEN) ou do Firestore config/integracoes
// (editável no Admin > Lojas). Nada fixo no código. O envio nunca trava a tela:
// vai para uma fila local (localStorage) e é reenviado até dar certo.
// ──────────────────────────────────────────
const TAMANHOS = ["PP","P","M","G","GG","XG","40","42","44","46","48","50","52","54"];
const _env = (()=>{try{return import.meta.env||{};}catch(e){return {};}})();
const INTEG_LS="fv_integ_cfg", OUTBOX_LS="fv_outbox";
const lsGet=(k,def)=>{try{const v=localStorage.getItem(k);return v?JSON.parse(v):def;}catch(e){return def;}};
const lsSet=(k,v)=>{try{localStorage.setItem(k,JSON.stringify(v));}catch(e){}};
let INTEG = lsGet(INTEG_LS,{});
const setIntegCfg = cfg => { INTEG = cfg||{}; lsSet(INTEG_LS,INTEG); };
const integCfg = () => ({
  WEBHOOK_RESERVAS: _env.VITE_WEBHOOK_RESERVAS || INTEG.WEBHOOK_RESERVAS || "",
  WEBHOOK_SEM_TAMANHO: _env.VITE_WEBHOOK_SEM_TAMANHO || INTEG.WEBHOOK_SEM_TAMANHO || "",
  WEBHOOK_TOKEN: _env.VITE_WEBHOOK_TOKEN || INTEG.WEBHOOK_TOKEN || "",
});
let _outbox = lsGet(OUTBOX_LS,[]);
const _syncListeners = new Set();
const _notifySync = () => _syncListeners.forEach(f=>f(_outbox.length));
const _saveOutbox = () => { lsSet(OUTBOX_LS,_outbox); _notifySync(); };
let _flushing=false;
async function flushOutbox(){
  if(_flushing||!_outbox.length)return;
  _flushing=true;
  try{
    const cfg=integCfg();
    while(_outbox.length){
      const it=_outbox[0];
      const url=it.kind==="semtamanho"?cfg.WEBHOOK_SEM_TAMANHO:cfg.WEBHOOK_RESERVAS;
      if(!url||!cfg.WEBHOOK_TOKEN)break; // não configurado: mantém na fila
      let ok=false;
      try{
        const res=await fetch(`${url}${url.includes("?")?"&":"?"}token=${encodeURIComponent(cfg.WEBHOOK_TOKEN)}`,
          {method:"POST",headers:{"Content-Type":"text/plain;charset=utf-8"},body:JSON.stringify(it.payload),redirect:"follow"});
        const j=await res.json().catch(()=>null);
        ok=!!(res.ok&&j&&j.ok);
      }catch(e){ok=false;}
      if(!ok){it.tries=(it.tries||0)+1;_saveOutbox();break;}
      _outbox.shift();_saveOutbox();
    }
  }finally{_flushing=false;}
}
// key identifica o registro: uma atualização nova substitui a pendente (upsert).
function enqueueSync(kind,key,payload){
  _outbox=_outbox.filter(it=>!(it.kind===kind&&it.key===key));
  _outbox.push({kind,key,payload,tries:0,ts:Date.now()});
  _saveOutbox();
  flushOutbox();
}
if(typeof window!=="undefined"&&!window.__fvSyncInit){
  window.__fvSyncInit=true;
  window.addEventListener("online",flushOutbox);
  setInterval(flushOutbox,60000);
}
function SyncIndicator(){
  const [n,setN]=useState(_outbox.length);
  useEffect(()=>{_syncListeners.add(setN);return()=>_syncListeners.delete(setN);},[]);
  if(!n)return null;
  return(<div title="Aguardando conexão/envio para a planilha" onClick={flushOutbox}
    style={{position:"fixed",left:10,bottom:10,zIndex:9999,background:"#FDF6E3",border:"1px solid #C9A84C",color:"#A07820",borderRadius:20,padding:"5px 12px",fontSize:11,fontWeight:600,cursor:"pointer",boxShadow:"0 2px 8px rgba(0,0,0,.12)"}}>
    ⟳ {n} pendente{n>1?"s":""} de sincronizar</div>);
}

const pad2=n=>String(n).padStart(2,"0");
const ymdLocal=d=>`${d.getFullYear()}-${pad2(d.getMonth()+1)}-${pad2(d.getDate())}`;
const ymdhmLocal=d=>`${ymdLocal(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
const genIdReserva=()=>{const d=new Date();return `RES-${d.getFullYear()}${pad2(d.getMonth()+1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}-${Math.random().toString(36).slice(2,6).toUpperCase().padEnd(4,"X")}`;};
const genIdRegistro=()=>{const d=new Date();return `SEM-${d.getFullYear()}${pad2(d.getMonth()+1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}-${Math.random().toString(36).slice(2,6).toUpperCase().padEnd(4,"X")}`;};
// Telefone → "+55DDDNUMERO" ou null se inválido (12 ou 13 dígitos depois do "55" = DDD + 8/9 dígitos... aqui: 10 ou 11 dígitos após 55).
function normalizePhoneBR(raw=""){
  let d=String(raw).replace(/\D/g,"");
  if(d.startsWith("55")&&(d.length===12||d.length===13)) {/* já com 55 */}
  else if(d.length===10||d.length===11) d="55"+d;
  else return null;
  return (d.length===12||d.length===13)?"+"+d:null;
}
const firstName=n=>String(n||"").trim().split(/\s+/)[0]||"";
const last4=p=>{const d=String(p||"").replace(/\D/g,"");return d.length>=4?`•••• ${d.slice(-4)}`:"••••";};
// status interno → status da planilha
const sheetStatus=st=>st==="CONVERTIDA"||st==="PARCIAL"?"retirou":(st==="CANCELADA"||st==="PERDIDA")?"desistiu":"aberta";
function reservaToRow(r){
  const it=(r.items||[])[0]||{};
  const tel=r.telefone||(r.normalizedPhone?(normalizePhoneBR(r.normalizedPhone)||""):"");
  const retirada=r.data_retirada||(r.expiresAt?ymdLocal(new Date(r.expiresAt)):"");
  return{
    id_reserva:r.id_reserva||`RES-LEG-${r.reservationCode||r.id}`,
    loja:r.loja||r.storeName||"",
    vendedora:r.vendedora||r.currentResponsibleName||r.originalSellerName||"",
    cliente_nome:r.cliente_nome||firstName(r.customerName),
    telefone:tel,
    referencia:r.referencia||it.sku||it.productName||"",
    cor:r.cor||it.color||"",
    tamanho:r.tamanho||it.size||"",
    data_retirada:retirada,
    status:sheetStatus(r.status),
    observacao:r.observacao??r.notes??"",
    criado_em:r.criado_em||(r.createdAt?ymdhmLocal(new Date(r.createdAt)):""),
    atualizado_em:r.atualizado_em||(r.updatedAt?ymdhmLocal(new Date(r.updatedAt)):ymdhmLocal(new Date())),
  };
}
async function pushReservation(id){
  try{
    const snap=await getDoc(reservationRef(id)); if(!snap.exists())return;
    const r=snap.data();
    const row=reservaToRow({...r,atualizado_em:ymdhmLocal(new Date())});
    enqueueSync("reservas",row.id_reserva,row);
  }catch(e){}
}
// setDoc de reserva + envio à planilha (sem esperar a rede)
function setResDoc(ref,data,opts){
  const p=setDoc(ref,{...data,atualizado_em:ymdhmLocal(new Date())},opts);
  p.then(()=>pushReservation(ref.id)).catch(()=>{});
  setTimeout(()=>pushReservation(ref.id),2500); // offline: a escrita local já vale para a leitura
  return p;
}

// ──────────────────────────────────────────
// Reservas de clientes — produto separado para retorno posterior, a partir
// do motivo "Reservou para outro dia" no fluxo de não-venda. Um documento
// por reserva (não por loja): precisa ser buscável globalmente por telefone,
// código e produto, e sobrevive a vários fechamentos de dia.
// ──────────────────────────────────────────
const RESERVATION_STATUS = {
  ATIVA:              { label:"Ativa",               color:"#2563eb", bg:"#EAF1FE" },
  AGUARDANDO_RETORNO: { label:"Aguardando retorno",   color:"#2563eb", bg:"#EAF1FE" },
  VENCE_HOJE:         { label:"Vence hoje",           color:VI.yellow, bg:VI.yellowBg },
  VENCIDA:            { label:"Vencida",              color:VI.red,    bg:VI.redBg },
  RETORNOU:           { label:"Cliente retornou",     color:VI.terra,  bg:`${VI.blush}40` },
  CONVERTIDA:         { label:"Convertida em venda",  color:VI.green,  bg:VI.greenBg },
  PARCIAL:            { label:"Parcialmente vendida", color:"#C9762C", bg:"#FCEEE0" },
  CANCELADA:          { label:"Cancelada",            color:VI.muted,  bg:VI.surfaceAlt },
  PERDIDA:            { label:"Perdida",              color:VI.red,    bg:VI.redBg },
};
const RESERVATION_OPEN_STATUSES = ["ATIVA","AGUARDANDO_RETORNO","VENCE_HOJE","VENCIDA","RETORNOU"];
const LOSS_REASONS = [
  "Não gostou do produto","Tamanho ou caimento","Preço","Desistiu da compra",
  "Escolheu outro produto, mas não concluiu","Produto não estava disponível",
  "Reserva não foi encontrada","Atendimento","Outro",
];
const CANCEL_REASONS = [
  "Cliente desistiu","Não retornou","Não respondeu","Comprou em outro local",
  "Prazo venceu","Produto precisou ser liberado","Cadastro duplicado","Erro de cadastro","Outro",
];
const CONTACT_TYPES = [
  { id:"whatsapp_enviado",   label:"WhatsApp enviado" },
  { id:"ligacao",            label:"Ligação realizada" },
  { id:"cliente_respondeu",  label:"Cliente respondeu" },
  { id:"cliente_confirmou",  label:"Cliente confirmou retorno" },
  { id:"pediu_extensao",     label:"Cliente pediu extensão" },
  { id:"sem_resposta",       label:"Sem resposta" },
  { id:"outro",              label:"Outro" },
];
const DEFAULT_RESERVATION_DAYS = 3; // prazo padrão quando a loja não tem configuração própria

const normalizePhone = (raw="") => raw.replace(/\D/g,"");
const maskPhone = (raw="") => {
  const d=normalizePhone(raw).slice(0,11);
  if(d.length<=2) return d;
  if(d.length<=6) return `(${d.slice(0,2)}) ${d.slice(2)}`;
  if(d.length<=10) return `(${d.slice(0,2)}) ${d.slice(2,6)}-${d.slice(6)}`;
  return `(${d.slice(0,2)}) ${d.slice(2,7)}-${d.slice(7,11)}`;
};
const genReservationCode = () => `RES-${Date.now().toString(36).toUpperCase().slice(-4)}${Math.random().toString(36).slice(2,4).toUpperCase()}`;

// Status "ao vivo": Vencida/Vence hoje são calculados na hora, não persistidos —
// evita gravações concorrentes só por causa da passagem do tempo. Status finais
// (convertida, cancelada, perdida, parcial, retornou) nunca são sobrescritos aqui.
const liveReservationStatus = (r, now=new Date()) => {
  if(!RESERVATION_OPEN_STATUSES.includes(r.status) || r.status==="RETORNOU") return r.status;
  const exp=new Date(r.expiresAt);
  if(exp<now) return "VENCIDA";
  if(exp.toDateString()===now.toDateString()) return "VENCE_HOJE";
  return r.status==="AGUARDANDO_RETORNO"?"AGUARDANDO_RETORNO":"ATIVA";
};
const reservationTotals = (items=[]) => ({
  totalPieces: items.reduce((a,it)=>a+(Number(it.reservedQuantity)||0),0),
  estimatedTotal: items.reduce((a,it)=>a+(Number(it.finalUnitPrice)||0)*(Number(it.reservedQuantity)||0),0),
});

// Cria a reserva (a partir do fluxo "Reservou para outro dia" ou avulsa pela
// central) e o registro de cliente (dedupe por telefone normalizado).
async function createReservation({
  storeId, storeName, sellerName, originalServiceId=null,
  customerName, customerPhone, contactAuthorized=false, preferredContact="whatsapp",
  customerNeed="", notes="", items, expectedReturnAt, expiresAt, createdBy, extra={},
}){
  const normalized=normalizePhone(customerPhone);
  const now=new Date().toISOString();
  const itemsCalc=items.map(it=>{
    const unitPrice=Number(it.unitPrice)||0, discount=Number(it.discount)||0;
    return{
      id:uid(), sku:(it.sku||"").trim(), productName:it.productName.trim(), brand:(it.brand||"").trim(),
      color:(it.color||"").trim(), size:(it.size||"").trim(), reservedQuantity:Math.max(1,Number(it.qty)||1),
      remainingQuantity:Math.max(1,Number(it.qty)||1), unitPrice, expectedDiscount:discount,
      finalUnitPrice:Math.max(0,unitPrice-discount), itemStatus:"RESERVADO", notes:(it.notes||"").trim(),
    };
  });
  const{totalPieces,estimatedTotal}=reservationTotals(itemsCalc);
  const reservation={
    id:uid(), reservationCode:genReservationCode(),
    originalServiceId, storeId, storeName, originalSellerName:sellerName, currentResponsibleName:sellerName,
    customerName:customerName.trim(), customerPhone:maskPhone(normalized), normalizedPhone:normalized,
    contactAuthorized, preferredContact, customerNeed, notes,
    items:itemsCalc, totalPieces, estimatedTotal, convertedTotal:0, soldItemsQuantity:0,
    status:"ATIVA", expectedReturnAt, expiresAt,
    createdBy, createdAt:now, updatedAt:now, cancelledAt:null, cancellationReason:null,
    contacts:[], conversions:[],
    history:[{id:uid(), action:"CRIADA", previousStatus:null, newStatus:"ATIVA", justification:"", createdBy, createdAt:now}],
  };
  // dados estruturados (planilha)
  const idRes=genIdReserva();
  const first=itemsCalc[0]||{};
  const agora=new Date();
  Object.assign(reservation,{
    id_reserva:idRes, loja:storeName, vendedora:sellerName, cliente_nome:firstName(customerName),
    telefone:extra.telefone||"", referencia:extra.referencia||first.sku||first.productName||"", cor:extra.cor||first.color||"",
    tamanho:extra.tamanho||first.size||"", data_retirada:extra.data_retirada||ymdLocal(new Date(expiresAt)),
    observacao:(extra.observacao||"").slice(0,140), criado_em:ymdhmLocal(agora), atualizado_em:ymdhmLocal(agora),
  });
  // entra na fila de envio ANTES de esperar o Firestore (funciona offline)
  const _row=reservaToRow(reservation);enqueueSync("reservas",_row.id_reserva,_row);
  await setDoc(reservationRef(reservation.id), reservation);
  await setDoc(customerRef(normalized), {name:customerName.trim(), phone:maskPhone(normalized), normalizedPhone:normalized, whatsappAuthorized:contactAuthorized, updatedAt:serverTimestamp()}, {merge:true});
  return reservation;
}

// Checa reservas ativas do mesmo telefone antes de salvar (aviso, não bloqueio).
async function findActiveReservationsByPhone(phone,storeId=null){
  const normalized=normalizePhone(phone);
  if(normalized.length<8) return [];
  // No modo seguro a loja só pode ler as próprias reservas: filtra por loja e ordena aqui.
  const q=SECURE&&storeId?query(reservationsCol(),where("storeId","==",storeId)):query(reservationsCol(), orderBy("createdAt","desc"));
  const snap=await getDocs(q);
  return snap.docs.map(d=>d.data()).filter(r=>r.normalizedPhone===normalized&&RESERVATION_OPEN_STATUSES.includes(liveReservationStatus(r)));
}

async function addReservationContact(reservationId,{type,result="",notes="",nextActionAt=null,createdBy}){
  const snap=await getDoc(reservationRef(reservationId)); if(!snap.exists())return;
  const r=snap.data();
  const contact={id:uid(),type,result,notes,nextActionAt,createdBy,createdAt:new Date().toISOString()};
  await setResDoc(reservationRef(reservationId),{contacts:[...(r.contacts||[]),contact],updatedAt:new Date().toISOString()},{merge:true});
}

async function extendReservationDeadline(reservationId,{newExpiresAt,justification,createdBy}){
  const snap=await getDoc(reservationRef(reservationId)); if(!snap.exists())return;
  const r=snap.data();
  const now=new Date().toISOString();
  const hist={id:uid(),action:"PRORROGACAO",previousStatus:r.status,newStatus:r.status,previousData:{expiresAt:r.expiresAt},newData:{expiresAt:newExpiresAt},justification,createdBy,createdAt:now};
  await setResDoc(reservationRef(reservationId),{expiresAt:newExpiresAt,status:r.status==="VENCIDA"?"ATIVA":r.status,history:[...(r.history||[]),hist],updatedAt:now},{merge:true});
}

async function reassignReservationResponsible(reservationId,{newResponsibleName,justification,createdBy}){
  const snap=await getDoc(reservationRef(reservationId)); if(!snap.exists())return;
  const r=snap.data();
  const now=new Date().toISOString();
  const hist={id:uid(),action:"REATRIBUICAO",previousStatus:r.status,newStatus:r.status,previousData:{responsible:r.currentResponsibleName},newData:{responsible:newResponsibleName},justification,createdBy,createdAt:now};
  await setResDoc(reservationRef(reservationId),{currentResponsibleName:newResponsibleName,history:[...(r.history||[]),hist],updatedAt:now},{merge:true});
}

async function markReservationReturnedNoSale(reservationId,{reason,notes="",createdBy}){
  const snap=await getDoc(reservationRef(reservationId)); if(!snap.exists())return;
  const r=snap.data();
  const now=new Date().toISOString();
  const hist={id:uid(),action:"RETORNOU_SEM_COMPRA",previousStatus:r.status,newStatus:"PERDIDA",justification:reason,createdBy,createdAt:now};
  await setResDoc(reservationRef(reservationId),{status:"PERDIDA",returnedAt:r.returnedAt||now,cancelledAt:now,cancellationReason:reason,notes:notes?`${r.notes||""}\n${notes}`.trim():r.notes,history:[...(r.history||[]),hist],updatedAt:now},{merge:true});
}

async function cancelOrLoseReservation(reservationId,{outcome,reason,notes="",createdBy}){
  const snap=await getDoc(reservationRef(reservationId)); if(!snap.exists())return;
  const r=snap.data();
  const now=new Date().toISOString();
  const hist={id:uid(),action:outcome,previousStatus:r.status,newStatus:outcome,justification:reason,createdBy,createdAt:now};
  await setResDoc(reservationRef(reservationId),{status:outcome,cancelledAt:now,cancellationReason:reason,notes:notes?`${r.notes||""}\n${notes}`.trim():r.notes,history:[...(r.history||[]),hist],updatedAt:now},{merge:true});
}

// Remarcar retirada: nova data, status volta para "aberta" (ATIVA), com histórico.
async function rescheduleReservation(reservationId,{newDate,createdBy}){
  const snap=await getDoc(reservationRef(reservationId)); if(!snap.exists())return;
  const r=snap.data();
  const now=new Date().toISOString();
  const prevDate=r.data_retirada||(r.expiresAt?ymdLocal(new Date(r.expiresAt)):"");
  const [y,m,d]=newDate.split("-").map(Number);
  const endOfDay=new Date(y,m-1,d,23,59,0).toISOString();
  const noon=new Date(y,m-1,d,12,0,0).toISOString();
  const hist={id:uid(),action:"REMARCADA",previousStatus:sheetStatus(r.status),newStatus:"aberta",previousData:{data_retirada:prevDate},newData:{data_retirada:newDate},justification:"",createdBy,createdAt:now};
  await setResDoc(reservationRef(reservationId),{data_retirada:newDate,expiresAt:endOfDay,expectedReturnAt:noon,status:"ATIVA",
    history:[...(r.history||[]),hist],updatedAt:now},{merge:true});
}

// Conversão integral — impede uma segunda conversão total (status já CONVERTIDA).
async function convertReservationFull(reservationId,{sellerName,storeId,saleReference="",notes="",createdBy}){
  const snap=await getDoc(reservationRef(reservationId)); if(!snap.exists())return null;
  const r=snap.data();
  if(r.status==="CONVERTIDA") return null;
  const now=new Date().toISOString();
  const items=(r.items||[]).map(it=>({...it,remainingQuantity:0,itemStatus:"VENDIDO"}));
  const soldQty=items.reduce((a,it)=>a+it.reservedQuantity,0);
  const totalSaleValue=items.reduce((a,it)=>a+it.finalUnitPrice*it.reservedQuantity,0);
  const conversion={
    id:uid(), sellerName, storeId, convertedAt:now, saleReference,
    reservedItemsValue:totalSaleValue, additionalItemsValue:0, totalSaleValue,
    reservedItemsQuantity:soldQty, additionalItemsQuantity:0, conversionType:"INTEGRAL",
    notes, createdBy, items:items.map(it=>({sku:it.sku,productName:it.productName,qty:it.reservedQuantity,finalPrice:it.finalUnitPrice})),
  };
  const hist={id:uid(),action:"CONVERTIDA",previousStatus:r.status,newStatus:"CONVERTIDA",justification:"",createdBy,createdAt:now};
  await setResDoc(reservationRef(reservationId),{
    items, status:"CONVERTIDA", returnedAt:r.returnedAt||now, convertedTotal:(r.convertedTotal||0)+totalSaleValue, soldItemsQuantity:(r.soldItemsQuantity||0)+soldQty,
    conversions:[...(r.conversions||[]),conversion], history:[...(r.history||[]),hist], updatedAt:now,
  },{merge:true});
  return conversion;
}

// Venda parcial — vende só parte do saldo; o restante some (se a cliente não quer
// mais) ou permanece reservado (novo saldo, ainda convertível depois).
async function convertReservationPartial(reservationId,{soldItems,sellerName,storeId,saleReference="",notes="",keepRemaining,createdBy}){
  const snap=await getDoc(reservationRef(reservationId)); if(!snap.exists())return null;
  const r=snap.data();
  const now=new Date().toISOString();
  let reservedItemsValue=0, reservedItemsQty=0;
  const items=(r.items||[]).map(it=>{
    const sold=soldItems.find(s=>s.itemId===it.id);
    if(!sold) return it;
    const qty=Math.min(Math.max(0,Number(sold.qtySold)||0), it.remainingQuantity);
    if(qty<=0) return it;
    const finalPrice=Number(sold.finalPrice)||it.finalUnitPrice;
    reservedItemsValue+=qty*finalPrice; reservedItemsQty+=qty;
    const remaining=it.remainingQuantity-qty;
    return{...it, remainingQuantity:keepRemaining?remaining:0, itemStatus:remaining<=0?"VENDIDO":(keepRemaining?"PARCIAL":"ENCERRADO")};
  });
  const allSold=items.every(it=>it.remainingQuantity<=0);
  const conversion={
    id:uid(), sellerName, storeId, convertedAt:now, saleReference,
    reservedItemsValue, additionalItemsValue:0, totalSaleValue:reservedItemsValue,
    reservedItemsQuantity:reservedItemsQty, additionalItemsQuantity:0, conversionType:"PARCIAL",
    notes, createdBy, items:soldItems,
  };
  const hist={id:uid(),action:allSold?"CONVERTIDA":"VENDA_PARCIAL",previousStatus:r.status,newStatus:allSold?"CONVERTIDA":"PARCIAL",justification:"",createdBy,createdAt:now};
  await setResDoc(reservationRef(reservationId),{
    items, status:allSold?"CONVERTIDA":"PARCIAL", returnedAt:r.returnedAt||now,
    convertedTotal:(r.convertedTotal||0)+reservedItemsValue, soldItemsQuantity:(r.soldItemsQuantity||0)+reservedItemsQty,
    conversions:[...(r.conversions||[]),conversion], history:[...(r.history||[]),hist], updatedAt:now,
  },{merge:true});
  return conversion;
}

// Registro de retirada — a cliente voltou e levou a(s) peça(s) reservada(s). Marca o
// retorno efetivo (base do indicador "retornos no prazo"); a venda em si continua sendo
// registrada em "Converter em venda". Em reserva aberta, a situação vira "Cliente retornou".
async function registerReservationPickup(reservationId,{at,pickedUpBy,notes="",createdBy}){
  const snap=await getDoc(reservationRef(reservationId)); if(!snap.exists())return;
  const r=snap.data();
  const now=new Date().toISOString();
  const when=at||now;
  const pickup={id:uid(),at:when,pickedUpBy:(pickedUpBy||"").trim(),notes:(notes||"").trim(),createdBy,createdAt:now};
  const reopen=["ATIVA","AGUARDANDO_RETORNO","VENCE_HOJE","VENCIDA"].includes(r.status);
  const newStatus=reopen?"RETORNOU":r.status;
  const hist={id:uid(),action:"RETIRADA",previousStatus:r.status,newStatus,justification:pickup.pickedUpBy?`Retirada por ${pickup.pickedUpBy}${pickup.notes?` — ${pickup.notes}`:""}`:pickup.notes,createdBy,createdAt:now};
  await setResDoc(reservationRef(reservationId),{pickups:[...(r.pickups||[]),pickup],returnedAt:r.returnedAt||when,status:newStatus,history:[...(r.history||[]),hist],updatedAt:now},{merge:true});
}

// Retorno efetivo da cliente (reservas antigas, sem returnedAt, usam o 1º evento de retorno).
const getReturnedAt = (r) => r.returnedAt
  || (r.pickups&&r.pickups[0]?.at)
  || (r.conversions&&r.conversions[0]?.convertedAt)
  || ((r.history||[]).find(h=>h.action==="RETORNOU_SEM_COMPRA")?.createdAt)
  || null;
// Prazo do retorno = o dia combinado inteiro (até 23:59).
const returnDeadline = (r) => {const d=new Date(r.expectedReturnAt);d.setHours(23,59,59,999);return d;};
// % de retornos feitos no prazo: considera quem já voltou + quem não voltou e já passou do dia
// combinado (ou foi cancelada/perdida sem voltar). Ainda no prazo, sem retorno = "aguardando".
const returnOnTimeStats = (list,now=new Date()) => {
  const NON_LOSS=["Cadastro duplicado","Erro de cadastro"];
  let returned=0,onTime=0,missed=0,pending=0;
  list.filter(r=>r.expectedReturnAt&&!(r.status==="CANCELADA"&&NON_LOSS.includes(r.cancellationReason))).forEach(r=>{
    const at=getReturnedAt(r);
    if(at){returned++;if(new Date(at)<=returnDeadline(r))onTime++;}
    else if(r.status==="CANCELADA"||r.status==="PERDIDA"||returnDeadline(r)<now)missed++;
    else pending++;
  });
  const base=returned+missed;
  return{returned,onTime,late:returned-onTime,missed,pending,base,pct:base?Math.round((onTime/base)*100):0};
};

// ── Exportação da lista diária de reservas (planilha CSV e PDF/impressão) ──
// Lista do dia = reservas com retorno combinado naquela data (+ opcionalmente as ainda
// em aberto de dias anteriores, que são as que precisam de contato).
const dayKey = (d) => new Date(d).toLocaleDateString("sv-SE");
const reservationsForDay = (list,day,includeOverdue,now=new Date()) => list.filter(r=>{
  if(!r.expectedReturnAt)return false;
  const k=dayKey(r.expectedReturnAt);
  if(k===day)return true;
  return includeOverdue&&k<day&&!getReturnedAt(r)&&RESERVATION_OPEN_STATUSES.includes(liveReservationStatus(r,now));
}).sort((a,b)=>new Date(a.expectedReturnAt)-new Date(b.expectedReturnAt));

const reservationExportRow = (r,now=new Date()) => {
  const live=liveReservationStatus(r,now);
  const ret=getReturnedAt(r);
  const lastContact=(r.contacts||[]).slice(-1)[0];
  const result=r.status==="CONVERTIDA"?"Convertida em venda":r.status==="PARCIAL"?"Venda parcial":r.status==="PERDIDA"?(r.cancellationReason||"Perdida"):r.status==="CANCELADA"?(r.cancellationReason||"Cancelada"):"";
  const fmtDT=(iso)=>iso?`${fmtShort(iso)} ${fmtTime(iso)}`:"";
  return{
    Loja:r.storeName||"",Codigo:r.reservationCode||"",Cliente:r.customerName||"",Telefone:r.customerPhone||"",
    Pecas:(r.items||[]).map(it=>`${it.reservedQuantity}x ${it.productName}${[it.sku,it.color,it.size].filter(Boolean).length?` (${[it.sku,it.color,it.size].filter(Boolean).join(" · ")})`:""}`).join("; "),
    Valor:Number(r.estimatedTotal||0).toFixed(2).replace(".",","),
    Retorno:fmtDT(r.expectedReturnAt),ValidaAte:fmtDT(r.expiresAt),
    Responsavel:r.currentResponsibleName||"",Situacao:RESERVATION_STATUS[live]?.label||live,
    UltimoContato:lastContact?`${fmtDT(lastContact.createdAt)} — ${CONTACT_TYPES.find(t=>t.id===lastContact.type)?.label||lastContact.type}`:"",
    Retirada:fmtDT(ret),NoPrazo:ret?(new Date(ret)<=returnDeadline(r)?"Sim":"Não"):"",Resultado:result,
  };
};
const RES_EXPORT_COLS=[["Loja","Loja"],["Codigo","Código"],["Cliente","Cliente"],["Telefone","Telefone"],["Pecas","Peça reservada"],["Valor","Valor (R$)"],["Retorno","Retorno combinado"],["ValidaAte","Válida até"],["Responsavel","Responsável"],["Situacao","Situação"],["UltimoContato","Último contato"],["Retirada","Retirada"],["NoPrazo","No prazo?"],["Resultado","Resultado"]];

function exportReservationsCSV(list,filename){
  const now=new Date();
  const csvEsc=v=>`"${String(v??"").replace(/"/g,'""')}"`;
  const rows=list.map(r=>reservationExportRow(r,now));
  // BOM + separador ";" para o Excel em português abrir direto, com acentos corretos.
  const csv="\uFEFF"+[RES_EXPORT_COLS.map(([,h])=>csvEsc(h)).join(";"),...rows.map(row=>RES_EXPORT_COLS.map(([k])=>csvEsc(row[k])).join(";"))].join("\r\n");
  const blob=new Blob([csv],{type:"text/csv;charset=utf-8"});
  const a=document.createElement("a");
  a.href=URL.createObjectURL(blob);a.download=filename;document.body.appendChild(a);a.click();
  setTimeout(()=>{URL.revokeObjectURL(a.href);a.remove();},500);
}

function exportReservationsPDF(list,{title,subtitle}){
  const now=new Date();
  const esc=v=>String(v??"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
  const stores=[...new Set(list.map(r=>r.storeName||""))].sort((a,b)=>a.localeCompare(b));
  const cols=RES_EXPORT_COLS.filter(([k])=>["Codigo","Cliente","Telefone","Pecas","Retorno","Responsavel","Situacao","Retirada","Resultado"].includes(k));
  const sections=stores.map(st=>{
    const rows=list.filter(r=>(r.storeName||"")===st).map(r=>reservationExportRow(r,now));
    return `<h2>${esc(st)} <span>${rows.length} reserva${rows.length!==1?"s":""}</span></h2><table><thead><tr>${cols.map(([,h])=>`<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.map(row=>`<tr>${cols.map(([k])=>`<td>${esc(row[k])}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
  }).join("");
  const html=`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><title>${esc(title)}</title><style>
*{box-sizing:border-box}body{font-family:Arial,sans-serif;color:#2C2020;font-size:11px;margin:24px}
h1{font-size:18px;margin:0 0 2px}p.sub{color:#9E7E78;margin:0 0 16px}
h2{font-size:13px;margin:18px 0 6px;padding-bottom:4px;border-bottom:2px solid #F2B5C0}h2 span{font-weight:400;color:#9E7E78;font-size:11px}
table{width:100%;border-collapse:collapse}th{text-align:left;font-size:9px;text-transform:uppercase;color:#9E7E78;border-bottom:1px solid #EDD9D3;padding:4px}
td{padding:5px 4px;border-bottom:1px solid #F5EDE8;vertical-align:top}tr{page-break-inside:avoid}
</style></head><body><h1>${esc(title)}</h1><p class="sub">${esc(subtitle)} · gerado em ${fmtShort(now.toISOString())} ${fmtTime(now.toISOString())}</p>${list.length?sections:"<p>Nenhuma reserva neste dia.</p>"}</body></html>`;
  const w=window.open("","_blank");
  if(w){w.document.write(html);w.document.close();setTimeout(()=>w.print(),800);}
}

const waMessage = (r) => {
  const items=(r.items||[]).map(it=>`${it.reservedQuantity}x ${it.productName}${it.size?` (${it.size})`:""}`).join(", ");
  const prazo=r.expiresAt?new Date(r.expiresAt).toLocaleString("pt-BR",{day:"2-digit",month:"2-digit",hour:"2-digit",minute:"2-digit"}):"";
  return `Olá, ${r.customerName}! Aqui é ${r.currentResponsibleName}, da Via Íntima ${r.storeName}. Conforme combinamos, deixamos reservados para você: ${items}. Sua reserva ficará disponível até ${prazo}. Se precisar, pode falar com a gente por aqui.`;
};

// ──────────────────────────────────────────
// Logística — quando a venda é perdida por falta de peça/tamanho/cor, a
// vendedora informa a referência e o tamanho/cor pretendido, e um pedido
// abre imediatamente para a aux logística: verificar se dá pra transferir
// de outra loja ou se precisa mandar comprar. Coleção única no topo (não
// por loja), como reservations — a aux logística precisa ver tudo de uma vez.
// ──────────────────────────────────────────
const logisticsCol = () => collection(db,"logistics");
const logisticsRef = id => doc(db,"logistics",id);
const LOGISTICS_TRIGGER_OUTCOMES = ["sem_peca","sem_tamanho","sem_cor"];
// A distribuição em si acontece fora do app (no PDVnet/ERP). Aqui a Juliana só
// junta as referências pedidas pelas lojas (PENDENTE), marca "Distribuição feita"
// depois de resolver no ERP (vira DISTRIBUIDO) e, a partir daí, decide se aquela
// referência também precisa ir para compra (COMPRA) ou se já pode concluir sem comprar.
const LOGISTICS_STATUS = {
  PENDENTE:     { label:"Aguardando distribuição", color:"#2563eb", bg:"#EAF1FE" },
  DISTRIBUIDO:  { label:"Distribuição feita",       color:"#0F766E", bg:"#E6F5F3" },
  COMPRA:       { label:"Enviado p/ compra",        color:VI.terra,  bg:`${VI.blush}40` },
  RESOLVIDO:    { label:"Concluído",                color:VI.green,  bg:VI.greenBg },
  CANCELADO:    { label:"Cancelado",                color:VI.muted,  bg:VI.surfaceAlt },
};
const genLogisticsCode = () => `LOG-${Date.now().toString(36).toUpperCase().slice(-4)}${Math.random().toString(36).slice(2,4).toUpperCase()}`;
// Lista fechada de fornecedores — a Logística escolhe entre eles (não digita
// mais livremente), pra manter o nome padronizado e permitir agrupar/totalizar
// os pedidos de compra por fornecedor no painel do Admin.
const FORNECEDORES = [
  "BELLA","BEST MANUFART","CONFECÇÕES ROSEMERI","DANKA CONFECÇÕES","DESIR ATELIER",
  "DILADY","DULOREN","LAVAIMARIA","LIEBE LINGERIE","LOVE SECRET","LUA ENCANTADA",
  "MALU PIJAMAS","MARIA CANDIDA","MENSAGEIRO DOS SONHOS","PLIÉ","PZAMA CONCECÇÕES LTDA",
  "SELENE","SENSARE HOMEWEAR","VIA INTIMA","ZEE RUCCI",
].sort((a,b)=>a.localeCompare(b,"pt-BR"));

async function createLogisticsRequest({storeId,storeName,sellerName,originalServiceId=null,motivo,motivoLabel,reference,desired="",note="",createdBy,extra={}}){
  const now=new Date().toISOString();
  const request={
    id:uid(), code:genLogisticsCode(),
    storeId, storeName, sellerName, originalServiceId,
    motivo, motivoLabel, reference:reference.trim(), desired:desired.trim(), note:note.trim(),
    status:"PENDENTE", distributedAt:null, fornecedor:null, purchaseNote:null, handledBy:null,
    createdBy, createdAt:now, updatedAt:now, resolvedAt:null, ...extra,
    history:[{id:uid(),action:"CRIADO",createdBy,createdAt:now,justification:""}],
  };
  await setDoc(logisticsRef(request.id), request);
  return request;
}
// Distribuição feita — a peça já foi resolvida no PDVnet/ERP, isso é só o registro
// no app. Não fecha o pedido: ela ainda pode, depois, mandar essa referência pra
// compras (ou concluir direto, se não precisar comprar reposição).
async function markLogisticsDistribution(id,{note="",handledBy}){
  const snap=await getDoc(logisticsRef(id)); if(!snap.exists())return;
  const r=snap.data(); const now=new Date().toISOString();
  const hist={id:uid(),action:"DISTRIBUICAO_CONCLUIDA",createdBy:handledBy,createdAt:now,justification:""};
  await setDoc(logisticsRef(id),{status:"DISTRIBUIDO",distributedAt:now,note:note?`${r.note||""}\n${note}`.trim():r.note,handledBy,history:[...(r.history||[]),hist],updatedAt:now},{merge:true});
}
async function markLogisticsPurchase(id,{fornecedor,purchaseNote="",handledBy}){
  const snap=await getDoc(logisticsRef(id)); if(!snap.exists())return;
  const r=snap.data(); const now=new Date().toISOString();
  const hist={id:uid(),action:"COMPRA",createdBy:handledBy,createdAt:now,justification:fornecedor};
  await setDoc(logisticsRef(id),{status:"COMPRA",fornecedor,purchaseNote,handledBy,history:[...(r.history||[]),hist],updatedAt:now},{merge:true});
}
async function resolveLogistics(id,{handledBy}){
  const snap=await getDoc(logisticsRef(id)); if(!snap.exists())return;
  const r=snap.data(); const now=new Date().toISOString();
  const hist={id:uid(),action:"RESOLVIDO",createdBy:handledBy,createdAt:now,justification:""};
  await setDoc(logisticsRef(id),{status:"RESOLVIDO",resolvedAt:now,handledBy,history:[...(r.history||[]),hist],updatedAt:now},{merge:true});
}
async function cancelLogistics(id,{reason="",handledBy}){
  const snap=await getDoc(logisticsRef(id)); if(!snap.exists())return;
  const r=snap.data(); const now=new Date().toISOString();
  const hist={id:uid(),action:"CANCELADO",createdBy:handledBy,createdAt:now,justification:reason};
  await setDoc(logisticsRef(id),{status:"CANCELADO",resolvedAt:now,handledBy,history:[...(r.history||[]),hist],updatedAt:now},{merge:true});
}
async function updateLogisticsFornecedor(id,{fornecedor,handledBy}){
  const snap=await getDoc(logisticsRef(id)); if(!snap.exists())return;
  const r=snap.data(); const now=new Date().toISOString();
  const hist={id:uid(),action:"FORNECEDOR_EDITADO",createdBy:handledBy,createdAt:now,justification:fornecedor};
  await setDoc(logisticsRef(id),{fornecedor,history:[...(r.history||[]),hist],updatedAt:now},{merge:true});
}

// ──────────────────────────────────────────
// Tarefas com SLA — checklist de abertura/fechamento + demandas avulsas
// da Supervisão. Ver Especificação_Funcional_Checklist_Inteligente v3.
// ──────────────────────────────────────────
const DEMAND_TYPES = {
  ABERTURA:   { label:"Abertura",   icon:"sun",  color:VI.gold,  bg:VI.yellowBg },
  FECHAMENTO: { label:"Fechamento", icon:"moon", color:VI.terra, bg:VI.surfaceAlt },
  AVULSA:     { label:"Avulsa",     icon:"bell", color:VI.terra, bg:`${VI.blush}40` },
};
const TASK_STATUS = {
  PENDENTE:              { label:"Pendente",                     color:VI.muted, bg:VI.surfaceAlt },
  CONCLUIDA_NO_PRAZO:    { label:"Concluída",                     color:VI.green, bg:VI.greenBg },
  CONCLUIDA_ATRASADA:    { label:"Concluída (atrasada)",          color:VI.yellow, bg:VI.yellowBg },
  ATRASADA:              { label:"Atrasada",                      color:VI.red, bg:VI.redBg },
  ESCALADA:              { label:"Escalada · supervisão avisada", color:VI.red, bg:VI.redBg },
};
// Regras de pontuação — espelham a spec v3, §7 (gamificação por tarefa).
// Cada tarefa fixa tem seu próprio valor-base (TASK_POINTS); atraso paga
// uma fração desse valor (LATE_RATIO), e observação preenchida soma um bônus fixo.
const TASK_SCORE = { QUALITY_BONUS:5, LATE_RATIO:0.2, PERFECT:15 };
const TASK_POINTS = {
  CAIXA_ABERTURA:10,
  DIARIA:10,
  LIMPEZA_ABERTURA:20,
  PARCIAL:20,
  LIMPEZA_FECHAMENTO:20,
  CAIXA_FECHAMENTO:20,
  AVULSA:10,
};
// Prazo (min a partir da abertura) das tarefas de abertura
const ABERTURA_SLA_MIN = { CAIXA:30, DIARIA:30, LIMPEZA:60 };
// Antecedência (min antes do fechamento) das tarefas de fechamento
const FECHAMENTO_LEAD_MIN = { LIMPEZA:60, CAIXA:30 };
// Escala de horário de fechamento por loja — ajuste aqui conforme a escala real.
const STORE_CLOSING_HOUR = {
  "centro": 19,
  "shopping icaraí": 19,
  "shopping icarai": 19,
  "center iv": 22,
  "itaipu": 22,
};
const getClosingHour = (storeName="") => STORE_CLOSING_HOUR[storeName.trim().toLowerCase()] ?? 21; // padrão se a loja não estiver na escala

// Menu rápido de demandas avulsas — o dia a dia que a Supervisão manda,
// além das 6 tarefas principais automáticas. Pode ser designado a uma
// vendedora específica ou deixado aberto à loja.
const QUICK_TASKS = [
  { title:"Arrumar sua seção",        description:"Organizar a seção de responsabilidade da vendedora." },
  { title:"Arrumar frente de loja",   description:"Organizar vitrine, entrada e fachada da loja." },
  { title:"Troca de vitrine",         description:"Trocar a vitrine conforme orientação da campanha." },
  { title:"Limpeza de estoque",       description:"Limpeza e organização da área de estoque." },
  { title:"Limpeza da copa",          description:"Limpeza da copa/área de descanso da equipe." },
  { title:"Limpeza do banheiro",      description:"Limpeza do banheiro da loja." },
  { title:"Reposição direcionada",    description:"Repor os itens indicados pela Supervisão." },
  { title:"Comunicado de campanha",   description:"Repassar a informação da campanha vigente para a equipe." },
];

const fmtCountdown = (dueAt,now) => {
  const m=Math.round((new Date(dueAt)-now)/60000);
  return m>=0?`vence em ${m}min`:`atrasado há ${Math.abs(m)}min`;
};
const fmtElapsed = (sinceAt,now) => `solicitada há ${Math.max(0,Math.round((now-new Date(sinceAt))/60000))}min`;

// Semeia o checklist fixo do dia — as tarefas principais, automáticas.
// Tudo o mais (vitrine, seção, limpeza pontual etc.) é demanda avulsa
// criada pela Supervisão em SupervisaoDashboard. Nenhuma tarefa passa por
// aprovação — a loja marca como realizada e ela fecha na hora.
//
// As tarefas fixas agora são cadastradas pela Supervisão (doc config/tarefasFixas),
// iguais para todas as lojas. DEFAULT_FIXED_TASKS reproduz o checklist original e
// vale enquanto a Supervisão ainda não salvou uma lista própria.
// Prazo (deadline): "clock" = hora fixa do dia; "afterOpen" = N min após a abertura;
// "beforeClose" = N min antes do fechamento da loja (escala em STORE_CLOSING_HOUR).
const fixedTasksRef = () => doc(db,"config","tarefasFixas");
const DEFAULT_FIXED_TASKS = [
  { id:"CAIXA_ABERTURA",     type:"ABERTURA",   title:"Conferência do Caixa", description:"Fundo de caixa contado e registrado na abertura.",  points:TASK_POINTS.CAIXA_ABERTURA,     mode:"afterOpen",   minutes:ABERTURA_SLA_MIN.CAIXA,        clock:"" },
  { id:"DIARIA",             type:"ABERTURA",   title:"Diária",               description:"Conferir/preencher a planilha de diária.",          points:TASK_POINTS.DIARIA,             mode:"afterOpen",   minutes:ABERTURA_SLA_MIN.DIARIA,       clock:"" },
  { id:"LIMPEZA_ABERTURA",   type:"ABERTURA",   title:"Limpeza de Loja",      description:"Piso, vitrine e provadores limpos antes da abertura.", points:TASK_POINTS.LIMPEZA_ABERTURA, mode:"afterOpen",   minutes:ABERTURA_SLA_MIN.LIMPEZA,      clock:"" },
  { id:"PARCIAL",            type:"FECHAMENTO", title:"Envio da Parcial",     description:"Enviar o parcial do dia para a Supervisão até 16h (tolerância até 16h30).", points:TASK_POINTS.PARCIAL, mode:"clock", minutes:0, clock:"16:30" },
  { id:"LIMPEZA_FECHAMENTO", type:"FECHAMENTO", title:"Limpeza de Loja",      description:"Limpeza geral da loja antes do fechamento.",        points:TASK_POINTS.LIMPEZA_FECHAMENTO, mode:"beforeClose", minutes:FECHAMENTO_LEAD_MIN.LIMPEZA,   clock:"" },
  { id:"CAIXA_FECHAMENTO",   type:"FECHAMENTO", title:"Fechamento de Caixa",  description:"Fundo de caixa contado e registrado no fechamento.", points:TASK_POINTS.CAIXA_FECHAMENTO,   mode:"beforeClose", minutes:FECHAMENTO_LEAD_MIN.CAIXA,     clock:"" },
];
const DEADLINE_MODES = {
  clock:       "Hora fixa do dia",
  afterOpen:   "Minutos após a abertura",
  beforeClose: "Minutos antes do fechamento",
};
const describeDeadline = (t) => t.mode==="clock" ? `até ${t.clock||"—"}` : t.mode==="afterOpen" ? `${t.minutes} min após a abertura` : `${t.minutes} min antes do fechamento`;

function computeFixedDueAt(tpl,openingIso,storeName){
  const min=60000, dayRef=new Date(openingIso);
  const at=(h,m=0)=>{const d=new Date(dayRef);d.setHours(h,m,0,0);return d;};
  if(tpl.mode==="clock"){
    const [h,m]=(tpl.clock||"00:00").split(":").map(Number);
    return at(h||0,m||0).toISOString();
  }
  if(tpl.mode==="beforeClose") return new Date(at(getClosingHour(storeName),0).getTime()-(Number(tpl.minutes)||0)*min).toISOString();
  return new Date(dayRef.getTime()+(Number(tpl.minutes)||0)*min).toISOString();
}

// Casa uma demanda do dia com o cadastro: itens novos usam templateId; os
// semeados antes desta mudança usam code (= id das tarefas padrão).
const matchesTemplate = (d,tpl) => d.templateId===tpl.id || (!d.templateId && d.code===tpl.id);

// Sincroniza o checklist de UMA loja com o cadastro central. Devolve a nova lista
// ou null se nada mudou (evita regravar à toa). Regras:
// - tarefa cadastrada e ausente no dia → criada (também cobre tarefa adicionada com o dia em andamento);
// - tarefa ainda em aberto → título/descrição/pontos/prazo acompanham o cadastro;
// - tarefa removida do cadastro e ainda em aberto → some; as já concluídas ficam no histórico;
// - o registro de conclusão é da loja (doc demands/{loja}); nunca é tocado aqui.
function syncFixedDemands(demands,openingIso,storeName,templates,now=new Date()){
  const OPEN=["PENDENTE","ATRASADA","ESCALADA"];
  let changed=false;
  const next=[];
  demands.forEach(d=>{
    if(d.type==="AVULSA"){next.push(d);return;}
    const tpl=templates.find(t=>matchesTemplate(d,t));
    if(!tpl){ if(OPEN.includes(d.status)){changed=true;return;} next.push(d);return; }
    if(!OPEN.includes(d.status)){next.push(d);return;}
    const dueAt=computeFixedDueAt(tpl,openingIso,storeName);
    const upd={title:tpl.title,description:tpl.description,points:Number(tpl.points)||0,type:tpl.type,dueAt,templateId:tpl.id,code:tpl.id};
    const diff=Object.keys(upd).some(k=>d[k]!==upd[k]);
    if(!diff){next.push(d);return;}
    changed=true;
    next.push({...d,...upd,status:new Date(dueAt)>now?"PENDENTE":d.status});
  });
  const blank={assignedTo:null,sentBy:null,note:"",pointsAwarded:0,completedBy:null,status:"PENDENTE",createdAt:openingIso,completedAt:null};
  templates.forEach(tpl=>{
    if(next.some(d=>d.type!=="AVULSA"&&matchesTemplate(d,tpl)))return;
    changed=true;
    next.push({id:`fixa_${tpl.id}`,templateId:tpl.id,code:tpl.id,type:tpl.type,title:tpl.title,description:tpl.description,points:Number(tpl.points)||0,dueAt:computeFixedDueAt(tpl,openingIso,storeName),...blank});
  });
  return changed?next:null;
}

const Icon = ({ name, size=16, color="currentColor", sw=1.5 }) => {
  const p = {
    plus:    <><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></>,
    x:       <><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></>,
    check:   <polyline points="20 6 9 17 4 12"/>,
    back:    <><line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/></>,
    chevR:   <polyline points="9 18 15 12 9 6"/>,
    chevD:   <polyline points="6 9 12 15 18 9"/>,
    chart:   <><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></>,
    print:   <><polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></>,
    user:    <><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></>,
    users:   <><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></>,
    store:   <><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></>,
    clock:   <><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></>,
    logout:  <><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></>,
    skip:    <><polygon points="5 4 15 12 5 20 5 4"/><line x1="19" y1="5" x2="19" y2="19"/></>,
    pause:   <><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></>,
    play:    <polygon points="5 3 19 12 5 21 5 3"/>,
    edit:    <><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></>,
    bell:    <><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></>,
    moon:    <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>,
    sun:     <><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/></>,
    settings:<><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></>,
    cal:     <><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></>,
    trend:   <><polyline points="23 6 13.5 15.5 8.5 10.5 1 18"/><polyline points="17 6 23 6 23 12"/></>,
    star:    <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>,
    list:    <><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></>,
    bookmark:<path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/>,
    phone:   <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.127.96.362 1.903.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.907.338 1.85.573 2.81.7A2 2 0 0 1 22 16.92z"/>,
    tag:     <><path d="M20.59 13.41L13.42 20.6a2 2 0 0 1-2.83 0L2.5 12.5V2h10.5l7.6 7.6a2 2 0 0 1 0 2.83z"/><circle cx="7" cy="7" r="1.5"/></>,
    copy:    <><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></>,
    search:  <><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></>,
    package: <><path d="M21 8l-9-5-9 5v8l9 5 9-5z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></>,
  };
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width={size} height={size} viewBox="0 0 24 24"
      fill="none" stroke={color} strokeWidth={sw} strokeLinecap="round" strokeLinejoin="round"
      style={{display:"inline-block",verticalAlign:"middle",flexShrink:0}}>
      {p[name]}
    </svg>
  );
};

const VILogo = ({ size=28, color=VI.terra }) => (
  <svg width={size} height={size} viewBox="0 0 40 40" fill="none">
    <circle cx="20" cy="20" r="8" stroke={color} strokeWidth="1.2"/>
    {[0,60,120].map(deg=>{const r=deg*Math.PI/180;return(
      <line key={deg} x1={20+18*Math.cos(r)} y1={20+18*Math.sin(r)}
            x2={20-18*Math.cos(r)} y2={20-18*Math.sin(r)} stroke={color} strokeWidth="1.2"/>
    );})}
    <text x="20" y="24.5" textAnchor="middle" fill={color}
      style={{fontSize:9,fontFamily:"Georgia,serif",letterSpacing:"0.05em"}}>VI</text>
  </svg>
);

const CSS = `
  @import url('https://fonts.googleapis.com/css2?family=DM+Sans:opsz,wght@9..40,300;9..40,400;9..40,500;9..40,600;9..40,700&display=swap');
  *{font-family:'DM Sans',sans-serif;box-sizing:border-box;-webkit-font-smoothing:antialiased;}
  input::placeholder{color:${VI.muted};}
  input:focus{border-color:${VI.terra}!important;box-shadow:0 0 0 3px ${VI.blush}40!important;outline:none;}
  button:hover:not(:disabled){opacity:.86;}
  button:active:not(:disabled){transform:scale(.97);}
  button:disabled{opacity:.4;cursor:not-allowed;}
  select{appearance:auto;}
  ::-webkit-scrollbar{width:4px;}
  ::-webkit-scrollbar-thumb{background:${VI.border};border-radius:99px;}
  @keyframes fadeIn{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:translateY(0)}}
  @keyframes spin{to{transform:rotate(360deg)}}
  .fi{animation:fadeIn .2s ease forwards;}
  input[type=date]{color-scheme:light;}
`;

const Inp = ({style={},...p}) => (
  <input style={{display:"block",width:"100%",background:VI.cream,border:`1px solid ${VI.border}`,
    borderRadius:8,padding:"11px 14px",color:VI.carvao,fontSize:14,fontFamily:"inherit",
    marginBottom:12,outline:"none",boxSizing:"border-box",transition:"border-color .2s,box-shadow .2s",...style}} {...p}/>
);

const Btn = ({variant="primary",style={},...p}) => {
  const vs = {
    primary: {background:VI.terra,border:"none",color:"#fff",padding:"12px 20px",fontSize:14,fontWeight:600,borderRadius:8},
    ghost:   {background:"transparent",border:`1px solid ${VI.border}`,color:VI.muted,padding:"9px 14px",fontSize:13,borderRadius:8},
    accent:  {background:VI.terra,border:"none",color:"#fff",padding:"9px 14px",fontSize:13,fontWeight:600,borderRadius:8},
    danger:  {background:VI.red,border:"none",color:"#fff",padding:"9px 14px",fontSize:13,fontWeight:600,borderRadius:8},
    success: {background:VI.green,border:"none",color:"#fff",padding:"9px 14px",fontSize:13,fontWeight:600,borderRadius:8},
    dark:    {background:VI.carvao,border:"none",color:VI.cream,padding:"9px 14px",fontSize:13,fontWeight:600,borderRadius:8},
    sm:      {background:"transparent",border:`1px solid ${VI.border}`,color:VI.muted,padding:"5px 10px",fontSize:11,borderRadius:6},
  };
  return <button style={{cursor:"pointer",fontFamily:"inherit",transition:"all .15s",...(vs[variant]||{}),...style}} {...p}/>;
};

const Modal = ({children,onClose,closeable=true}) => (
  <div onClick={closeable?onClose:undefined}
    style={{position:"fixed",inset:0,background:"rgba(44,32,32,.5)",backdropFilter:"blur(3px)",
            display:"flex",alignItems:"center",justifyContent:"center",zIndex:999,padding:20}}>
    <div onClick={e=>e.stopPropagation()}
      style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:16,padding:"30px 26px",
              maxWidth:460,width:"100%",position:"relative",maxHeight:"90vh",overflowY:"auto",
              boxShadow:"0 24px 48px rgba(44,32,32,.18)"}}>
      {closeable&&<button onClick={onClose}
        style={{position:"absolute",top:12,right:12,background:"none",border:"none",
                cursor:"pointer",padding:6,borderRadius:6,color:VI.muted,display:"flex"}}>
        <Icon name="x" size={14} color={VI.muted}/>
      </button>}
      {children}
    </div>
  </div>
);

const MIcon = ({name,color=VI.terra,bg}) => (
  <div style={{width:44,height:44,background:bg||`${VI.blush}40`,borderRadius:10,
               display:"flex",alignItems:"center",justifyContent:"center",marginBottom:14}}>
    <Icon name={name} size={20} color={color}/>
  </div>
);

const AppShell = ({children}) => (
  <div style={{minHeight:"100vh",background:VI.bg,color:VI.carvao}}>
    <style>{CSS}</style>
    <div style={{maxWidth:640,margin:"0 auto",paddingBottom:80}}>{children}</div>
  </div>
);

const Topbar = ({title,sub,actions}) => (
  <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",
               padding:"16px 22px 12px",borderBottom:`1px solid ${VI.border}`,
               flexWrap:"wrap",gap:10,background:VI.surface,position:"sticky",top:0,zIndex:10}}>
    <div>
      <div style={{display:"flex",alignItems:"center",gap:8}}>
        <VILogo size={20}/>
        <span style={{fontSize:17,fontWeight:600,color:VI.carvao,letterSpacing:"-0.01em"}}>{title}</span>
      </div>
      <div style={{fontSize:12,color:VI.muted,marginTop:2,display:"flex",alignItems:"center",gap:5}}>{sub}</div>
    </div>
    <div style={{display:"flex",gap:7,flexWrap:"wrap"}}>{actions}</div>
  </div>
);

const StatsRow = ({items}) => (
  <div style={{display:"flex",borderBottom:`1px solid ${VI.border}`,background:VI.surface}}>
    {items.map((s,i)=>(
      <div key={i} style={{flex:1,display:"flex",flexDirection:"column",alignItems:"center",
                            padding:"12px 6px",borderRight:i<items.length-1?`1px solid ${VI.border}`:"none"}}>
        <span style={{fontSize:22,fontWeight:700,letterSpacing:"-0.03em",color:s.color||VI.carvao,lineHeight:1}}>{s.num}</span>
        <span style={{fontSize:10,color:VI.muted,textTransform:"uppercase",letterSpacing:"0.05em",marginTop:4}}>{s.label}</span>
      </div>
    ))}
  </div>
);

const RSection = ({title,children}) => (
  <div style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,padding:18,marginTop:12}}>
    <div style={{fontSize:10,color:VI.muted,textTransform:"uppercase",letterSpacing:"0.06em",fontWeight:600,marginBottom:14}}>
      {title}
    </div>
    {children}
  </div>
);
export default function App() {
  const [screen,setScreen]=useState(SECURE?"boot":"login");
  const [store,setStore]=useState(null);
  const [authUid,setAuthUid]=useState(null);
  // Modo seguro: ao abrir o app, recupera a sessão salva no aparelho e vai direto para a tela do perfil.
  useEffect(()=>{
    if(!SECURE)return;
    return onAuthStateChanged(auth,async u=>{
      setAuthUid(u?.uid||null);
      if(!u){setStore(null);setScreen("login");return;}
      try{
        const prof=await getDoc(userRef(u.uid));
        const p=prof.exists()?prof.data():null;
        if(p?.role==="store"&&p.storeId){
          const pub=await getDoc(storePublicRef(p.storeId));
          setStore({id:p.storeId,name:pub.exists()?pub.data().name:p.storeId});setScreen("store");
        }else if(p&&["admin","supervisao","logistica"].includes(p.role)){setScreen(p.role);}
        else{await signOut(auth);setScreen("login");}
      }catch(e){await signOut(auth).catch(()=>{});setScreen("login");}
    });
  },[]);
  // Configuração dos webhooks: no modo seguro só dá para ler depois do login.
  useEffect(()=>{
    if(SECURE&&!authUid){flushOutbox();return;}
    const u=onSnapshot(doc(db,"config","integracoes"),sn=>{if(sn.exists()){setIntegCfg(sn.data());flushOutbox();}},()=>{});flushOutbox();return()=>u();
  },[authUid]);
  const logout=async()=>{setStore(null);setScreen("login");if(SECURE)await signOut(auth).catch(()=>{});};
  if(screen==="boot") return (
    <div style={{minHeight:"100vh",background:VI.bg,display:"flex",alignItems:"center",justifyContent:"center"}}>
      <style>{CSS}</style>
      <div style={{width:24,height:24,border:`2px solid ${VI.border}`,borderTopColor:VI.terra,borderRadius:"50%",animation:"spin .7s linear infinite"}}/>
    </div>
  );
  return (<>
    <SyncIndicator/>
    {screen==="login"&&<LoginPage onStore={s=>{setStore(s);setScreen("store");}} onAdmin={()=>setScreen("admin")} onSupervisao={()=>setScreen("supervisao")} onLogistica={()=>setScreen("logistica")}/>}
    {screen==="store"&&store&&<StoreApp store={store} onLogout={logout}/>}
    {screen==="admin"&&<AdminDashboard onLogout={logout}/>}
    {screen==="supervisao"&&<SupervisaoDashboard onLogout={logout}/>}
    {screen==="logistica"&&<LogisticaDashboard onLogout={logout}/>}
  </>);
}


// CSVs com as MESMAS colunas das abas da planilha (alternativa manual ao envio automático).
const SHEET_COLS_RES=["id_reserva","loja","vendedora","cliente_nome","telefone","referencia","cor","tamanho","data_retirada","status","observacao","criado_em","atualizado_em","tarefa_kommo"];
const SHEET_COLS_ST=["id_registro","loja","vendedora","data_hora","referencia","cor","tamanho"];
function downloadCSV(cols,rows,filename){
  const esc=v=>`"${String(v??"").replace(/"/g,'""')}"`;
  const csv="\uFEFF"+[cols.join(";"),...rows.map(r=>cols.map(c=>esc(r[c])).join(";"))].join("\r\n");
  const a=document.createElement("a");
  a.href=URL.createObjectURL(new Blob([csv],{type:"text/csv;charset=utf-8"}));a.download=filename;document.body.appendChild(a);a.click();
  setTimeout(()=>{URL.revokeObjectURL(a.href);a.remove();},500);
}
const semTamanhoRow=r=>({id_registro:r.id_registro||`SEM-LEG-${r.code||r.id}`,loja:r.storeName||"",vendedora:r.sellerName||"",
  data_hora:r.createdAt?ymdhmLocal(new Date(r.createdAt)):"",referencia:r.reference||"",cor:r.cor||"",tamanho:r.tamanho||r.desired||""});

function IntegracoesCard(){
  const [cfg,setCfg]=useState({WEBHOOK_RESERVAS:"",WEBHOOK_SEM_TAMANHO:"",WEBHOOK_TOKEN:""});
  const [msg,setMsg]=useState("");
  const [n,setN]=useState(_outbox.length);
  useEffect(()=>{_syncListeners.add(setN);return()=>_syncListeners.delete(setN);},[]);
  useEffect(()=>{const u=onSnapshot(doc(db,"config","integracoes"),sn=>{if(sn.exists())setCfg(c=>({...c,...sn.data()}));});return()=>u();},[]);
  const save=async()=>{
    try{await setDoc(doc(db,"config","integracoes"),{WEBHOOK_RESERVAS:cfg.WEBHOOK_RESERVAS.trim(),WEBHOOK_SEM_TAMANHO:cfg.WEBHOOK_SEM_TAMANHO.trim(),WEBHOOK_TOKEN:cfg.WEBHOOK_TOKEN.trim()});setMsg("Salvo.");flushOutbox();}
    catch(e){setMsg("Não foi possível salvar (permissão do Firestore). Use as variáveis VITE_WEBHOOK_* na Vercel.");}
  };
  const csvRes=async()=>{const sn=await getDocs(reservationsCol());downloadCSV(SHEET_COLS_RES,sn.docs.map(d=>({...reservaToRow(d.data()),tarefa_kommo:""})),`reservas_${ymdLocal(new Date())}.csv`);};
  const csvST=async()=>{const sn=await getDocs(logisticsCol());downloadCSV(SHEET_COLS_ST,sn.docs.map(d=>d.data()).filter(r=>r.motivo==="sem_tamanho").map(semTamanhoRow),`sem_tamanho_${ymdLocal(new Date())}.csv`);};
  const f=(k,ph)=><Inp value={cfg[k]||""} onChange={e=>setCfg(c=>({...c,[k]:e.target.value}))} placeholder={ph} style={{marginBottom:8}}/>;
  return(<div style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,padding:"14px 16px",marginBottom:18}}>
    <div style={{fontSize:11,fontWeight:600,textTransform:"uppercase",letterSpacing:"0.06em",color:VI.muted,marginBottom:10}}>Integração Google Planilhas</div>
    {f("WEBHOOK_RESERVAS","WEBHOOK_RESERVAS — URL do App da Web")}
    {f("WEBHOOK_SEM_TAMANHO","WEBHOOK_SEM_TAMANHO — URL do App da Web (pode ser a mesma)")}
    {f("WEBHOOK_TOKEN","Token secreto (o mesmo do Apps Script)")}
    <div style={{display:"flex",gap:8,flexWrap:"wrap",alignItems:"center"}}>
      <Btn variant="accent" onClick={save}>Salvar</Btn>
      <Btn variant="ghost" onClick={flushOutbox}>Enviar pendentes ({n})</Btn>
      <Btn variant="ghost" onClick={csvRes}>CSV reservas</Btn>
      <Btn variant="ghost" onClick={csvST}>CSV sem tamanho</Btn>
      {msg&&<span style={{fontSize:12,color:VI.muted}}>{msg}</span>}
    </div>
  </div>);
}

function LoginPage({onStore,onAdmin,onSupervisao,onLogistica}) {
  const [tab,setTab]=useState("store");
  const [stores,setStores]=useState([]);
  const [storeId,setStoreId]=useState("");
  const [pin,setPin]=useState("");
  const [adminPin,setAdminPin]=useState("");
  const [newAdminPin,setNewAdminPin]=useState("");
  const [firstRun,setFirstRun]=useState(null);
  const [supPin,setSupPin]=useState("");
  const [newSupPin,setNewSupPin]=useState("");
  const [firstRunSup,setFirstRunSup]=useState(null);
  const [logPin,setLogPin]=useState("");
  const [newLogPin,setNewLogPin]=useState("");
  const [firstRunLog,setFirstRunLog]=useState(null);
  const [err,setErr]=useState("");
  const [busy,setBusy]=useState(false);

  useEffect(()=>{
    // Modo seguro: antes do login só a lista pública (nome da loja) pode ser lida.
    const u=onSnapshot(collection(db,SECURE?"storesPublic":"stores"),snap=>{
      setStores(snap.docs.map(d=>({id:d.id,...d.data()})).filter(s=>s.active!==false).sort((a,b)=>a.name.localeCompare(b.name)));
    },()=>setStores([]));
    return()=>u();
  },[]);
  // Modo seguro: não existe mais "primeira vez — crie o PIN"; contas são criadas pelo script de migração.
  useEffect(()=>{if(SECURE){setFirstRun(false);return;}getDoc(adminRef()).then(d=>setFirstRun(!d.exists()));},[]);
  useEffect(()=>{if(SECURE){setFirstRunSup(false);return;}getDoc(supervisaoRef()).then(d=>setFirstRunSup(!d.exists()));},[]);
  useEffect(()=>{if(SECURE){setFirstRunLog(false);return;}getDoc(logisticaConfigRef()).then(d=>setFirstRunLog(!d.exists()));},[]);

  // Login pelo Firebase Authentication. Quem decide a tela depois é o App (onAuthStateChanged).
  const secureLogin=async(email,code)=>{
    try{await signInWithEmailAndPassword(auth,email,code);}
    catch(e){
      const c=e?.code||"";
      setErr(c==="auth/too-many-requests"?"Muitas tentativas. Aguarde alguns minutos.":
             c==="auth/network-request-failed"?"Sem internet. Tente de novo.":"PIN incorreto.");
      setBusy(false);
    }
  };

  const loginStore=async()=>{
    setErr("");setBusy(true);
    if(!storeId){setErr("Selecione uma loja.");setBusy(false);return;}
    if(!pin){setErr("Digite o PIN.");setBusy(false);return;}
    if(SECURE){await secureLogin(storeEmail(storeId),pin);return;}
    const snap=await getDoc(storeRef(storeId));
    if(!snap.exists()||snap.data().pin!==pin){setErr("PIN incorreto.");setBusy(false);return;}
    onStore({id:storeId,name:snap.data().name});
  };
  const loginAdmin=async()=>{
    setErr("");setBusy(true);
    if(!adminPin){setErr("Digite o PIN.");setBusy(false);return;}
    if(SECURE){await secureLogin(roleEmail("admin"),adminPin);return;}
    const snap=await getDoc(adminRef());
    if(!snap.exists()||snap.data().pin!==adminPin){setErr("PIN incorreto.");setBusy(false);return;}
    onAdmin();
  };
  const createPin=async()=>{
    if(newAdminPin.length<4){setErr("PIN deve ter pelo menos 4 dígitos.");return;}
    await setDoc(adminRef(),{pin:newAdminPin}); onAdmin();
  };
  const loginSupervisao=async()=>{
    setErr("");setBusy(true);
    if(!supPin){setErr("Digite o PIN.");setBusy(false);return;}
    if(SECURE){await secureLogin(roleEmail("supervisao"),supPin);return;}
    const snap=await getDoc(supervisaoRef());
    if(!snap.exists()||snap.data().pin!==supPin){setErr("PIN incorreto.");setBusy(false);return;}
    onSupervisao();
  };
  const createSupPin=async()=>{
    if(newSupPin.length<4){setErr("PIN deve ter pelo menos 4 dígitos.");return;}
    await setDoc(supervisaoRef(),{pin:newSupPin}); onSupervisao();
  };
  const loginLogistica=async()=>{
    setErr("");setBusy(true);
    if(!logPin){setErr("Digite o PIN.");setBusy(false);return;}
    if(SECURE){await secureLogin(roleEmail("logistica"),logPin);return;}
    const snap=await getDoc(logisticaConfigRef());
    if(!snap.exists()||snap.data().pin!==logPin){setErr("PIN incorreto.");setBusy(false);return;}
    onLogistica();
  };
  const createLogPin=async()=>{
    if(newLogPin.length<4){setErr("PIN deve ter pelo menos 4 dígitos.");return;}
    await setDoc(logisticaConfigRef(),{pin:newLogPin}); onLogistica();
  };

  if(firstRun===null||firstRunSup===null||firstRunLog===null) return (
    <div style={{minHeight:"100vh",background:VI.bg,display:"flex",alignItems:"center",justifyContent:"center"}}>
      <style>{CSS}</style>
      <div style={{width:24,height:24,border:`2px solid ${VI.border}`,borderTopColor:VI.terra,borderRadius:"50%",animation:"spin .7s linear infinite"}}/>
    </div>
  );

  return (
    <div style={{minHeight:"100vh",background:VI.bg,display:"flex",alignItems:"center",justifyContent:"center",padding:24}}>
      <style>{CSS}</style>
      <div style={{width:"100%",maxWidth:400}} className="fi">
        <div style={{textAlign:"center",marginBottom:32}}>
          <VILogo size={52} color={VI.terra}/>
          <h1 style={{fontSize:20,fontWeight:300,letterSpacing:"0.14em",color:VI.carvao,marginTop:14,textTransform:"uppercase",fontFamily:"Georgia,serif"}}>
            Via Íntima
          </h1>
          <p style={{color:VI.muted,fontSize:12,marginTop:4,letterSpacing:"0.04em"}}>Sistema de Atendimento</p>
        </div>

        <div style={{display:"flex",background:VI.surface,borderRadius:10,padding:3,marginBottom:18,border:`1px solid ${VI.border}`}}>
          {[["store","Loja"],["supervisao","Supervisão"],["logistica","Logística"],["admin","Administrador"]].map(([t,l])=>(
            <button key={t} onClick={()=>{setTab(t);setErr("");}}
              style={{flex:1,padding:"10px 0",border:"none",borderRadius:8,fontFamily:"inherit",fontSize:12,fontWeight:500,cursor:"pointer",
                      background:tab===t?VI.terra:"transparent",color:tab===t?"#fff":VI.muted,transition:"all .2s"}}>
              {l}
            </button>
          ))}
        </div>

        <div style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:14,padding:"26px 24px",boxShadow:"0 2px 12px rgba(44,32,32,.06)"}}>
          {tab==="store"&&<>
            <p style={{color:VI.muted,fontSize:13,marginBottom:16}}>Selecione a loja e insira o PIN</p>
            {stores.length===0
              ?<p style={{color:VI.muted,fontSize:13,textAlign:"center",padding:"16px 0",lineHeight:1.7}}>
                 Nenhuma loja cadastrada.<br/><span style={{fontSize:12,opacity:.7}}>Acesse como Administrador.</span>
               </p>
              :<>
                <select value={storeId} onChange={e=>setStoreId(e.target.value)}
                  style={{display:"block",width:"100%",background:VI.cream,border:`1px solid ${VI.border}`,
                          borderRadius:8,padding:"11px 14px",fontSize:14,fontFamily:"inherit",marginBottom:12,
                          cursor:"pointer",color:storeId?VI.carvao:VI.muted}}>
                  <option value="">Selecione a loja</option>
                  {stores.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
                <Inp type="password" placeholder="PIN da loja" value={pin}
                     onChange={e=>setPin(e.target.value)} onKeyDown={e=>e.key==="Enter"&&loginStore()}/>
              </>}
            {err&&<p style={{color:VI.red,fontSize:12,marginBottom:10}}>{err}</p>}
            <Btn variant="primary" style={{width:"100%"}} disabled={stores.length===0||busy} onClick={loginStore}>
              {busy?"Verificando…":"Entrar"}
            </Btn>
          </>}
          {tab==="supervisao"&&(firstRunSup
            ?<>
               <p style={{color:VI.muted,fontSize:13,marginBottom:16,lineHeight:1.6}}>Primeira vez — crie o PIN de supervisão.</p>
               <Inp type="password" placeholder="Criar PIN (mín. 4 dígitos)" value={newSupPin}
                    onChange={e=>setNewSupPin(e.target.value)} onKeyDown={e=>e.key==="Enter"&&createSupPin()}/>
               {err&&<p style={{color:VI.red,fontSize:12,marginBottom:10}}>{err}</p>}
               <Btn variant="primary" style={{width:"100%"}} onClick={createSupPin}>Criar PIN e entrar</Btn>
             </>
            :<>
               <p style={{color:VI.muted,fontSize:13,marginBottom:16}}>PIN de supervisão</p>
               <Inp type="password" placeholder="PIN de supervisão" value={supPin} autoFocus
                    onChange={e=>setSupPin(e.target.value)} onKeyDown={e=>e.key==="Enter"&&loginSupervisao()}/>
               {err&&<p style={{color:VI.red,fontSize:12,marginBottom:10}}>{err}</p>}
               <Btn variant="primary" style={{width:"100%"}} disabled={busy} onClick={loginSupervisao}>
                 {busy?"Verificando…":"Acessar painel"}
               </Btn>
             </>
          )}
          {tab==="logistica"&&(firstRunLog
            ?<>
               <p style={{color:VI.muted,fontSize:13,marginBottom:16,lineHeight:1.6}}>Primeira vez — crie o PIN de logística.</p>
               <Inp type="password" placeholder="Criar PIN (mín. 4 dígitos)" value={newLogPin}
                    onChange={e=>setNewLogPin(e.target.value)} onKeyDown={e=>e.key==="Enter"&&createLogPin()}/>
               {err&&<p style={{color:VI.red,fontSize:12,marginBottom:10}}>{err}</p>}
               <Btn variant="primary" style={{width:"100%"}} onClick={createLogPin}>Criar PIN e entrar</Btn>
             </>
            :<>
               <p style={{color:VI.muted,fontSize:13,marginBottom:16}}>PIN de logística</p>
               <Inp type="password" placeholder="PIN de logística" value={logPin} autoFocus
                    onChange={e=>setLogPin(e.target.value)} onKeyDown={e=>e.key==="Enter"&&loginLogistica()}/>
               {err&&<p style={{color:VI.red,fontSize:12,marginBottom:10}}>{err}</p>}
               <Btn variant="primary" style={{width:"100%"}} disabled={busy} onClick={loginLogistica}>
                 {busy?"Verificando…":"Acessar painel"}
               </Btn>
             </>
          )}
          {tab==="admin"&&(firstRun
            ?<>
               <p style={{color:VI.muted,fontSize:13,marginBottom:16,lineHeight:1.6}}>Primeira vez — crie o PIN de administrador.</p>
               <Inp type="password" placeholder="Criar PIN (mín. 4 dígitos)" value={newAdminPin}
                    onChange={e=>setNewAdminPin(e.target.value)} onKeyDown={e=>e.key==="Enter"&&createPin()}/>
               {err&&<p style={{color:VI.red,fontSize:12,marginBottom:10}}>{err}</p>}
               <Btn variant="primary" style={{width:"100%"}} onClick={createPin}>Criar PIN e entrar</Btn>
             </>
            :<>
               <p style={{color:VI.muted,fontSize:13,marginBottom:16}}>PIN de administrador</p>
               <Inp type="password" placeholder="PIN de administrador" value={adminPin} autoFocus
                    onChange={e=>setAdminPin(e.target.value)} onKeyDown={e=>e.key==="Enter"&&loginAdmin()}/>
               {err&&<p style={{color:VI.red,fontSize:12,marginBottom:10}}>{err}</p>}
               <Btn variant="primary" style={{width:"100%"}} disabled={busy} onClick={loginAdmin}>
                 {busy?"Verificando…":"Acessar painel"}
               </Btn>
             </>
          )}
        </div>
        <p style={{textAlign:"center",color:VI.muted,fontSize:11,marginTop:18,opacity:.5}}>Via Íntima · Sistema de Atendimento</p>
      </div>
    </div>
  );
}
function StoreApp({store,onLogout}) {
  const [view,setView]=useState("queue");
  const [session,setSession]=useState(null);
  const [queue,setQueue]=useState([]);
  const [services,setServices]=useState([]);
  const [curSvc,setCurSvc]=useState(null);
  const [step,setStep]=useState("main");
  const [subD,setSubD]=useState("");
  const [showAdd,setShowAdd]=useState(false);
  const [addPersonId,setAddPersonId]=useState("");
  const [roster,setRoster]=useState([]);
  const [confEnd,setConfEnd]=useState(null);
  const [confClose,setConfClose]=useState(false);
  const [editSvc,setEditSvc]=useState(null);
  const [editStep,setEditStep]=useState("main");
  const [editSubD,setEditSubD]=useState("");
  const [now,setNow]=useState(new Date());
  const [ready,setReady]=useState(false);
  const [demands,setDemands]=useState([]);
  const [demandsReady,setDemandsReady]=useState(false);
  const [fixedTpl,setFixedTpl]=useState(DEFAULT_FIXED_TASKS);
  const [tplReady,setTplReady]=useState(false);
  const [taskErr,setTaskErr]=useState({read:false,write:false});
  const [activeTask,setActiveTask]=useState(null);
  const [taskNote,setTaskNote]=useState("");
  const [taskWho,setTaskWho]=useState("");
  const [taskBonus,setTaskBonus]=useState({ABERTURA:false,FECHAMENTO:false});
  const [reservations,setReservations]=useState([]);
  const [reservationsReady,setReservationsReady]=useState(false);
  const [resSearch,setResSearch]=useState("");
  const [resStatusFilter,setResStatusFilter]=useState("");
  const [resDetail,setResDetail]=useState(null);
  const [resDraft,setResDraft]=useState(null);
  const [resSavedInfo,setResSavedInfo]=useState(null);
  const [resPhoneWarning,setResPhoneWarning]=useState([]);
  const [resSaving,setResSaving]=useState(false);
  const [resContactType,setResContactType]=useState("");
  const [resContactNotes,setResContactNotes]=useState("");
  const [resActionModal,setResActionModal]=useState(null); // "convert" | "partial" | "returned" | "cancel" | "lose" | "extend"
  const [resActionState,setResActionState]=useState({});
  const [logModal,setLogModal]=useState(null); // {motivo,motivoLabel,originalServiceId,sellerName,reference,desired,note}
  const [logSaving,setLogSaving]=useState(false);

  useEffect(()=>{const t=setInterval(()=>setNow(new Date()),30000);return()=>clearInterval(t);},[]);
  useEffect(()=>{
    const u=onSnapshot(storeRef(store.id),snap=>{
      if(snap.exists())setRoster(snap.data().roster||[]);
    });
    return()=>u();
  },[store.id]);
  useEffect(()=>{
    const u=onSnapshot(demandsRef(store.id),snap=>{
      setDemands(snap.exists()?(snap.data().items||[]):[]);
      setDemandsReady(true);
    });
    return()=>u();
  },[store.id]);
  useEffect(()=>{
    const u=onSnapshot(query(reservationsCol(),where("storeId","==",store.id)),snap=>{
      setReservations(snap.docs.map(d=>d.data()).sort((a,b)=>new Date(b.createdAt)-new Date(a.createdAt)));
      setReservationsReady(true);
    });
    return()=>u();
  },[store.id]);
  useEffect(()=>{
    const u=onSnapshot(sessionRef(store.id),snap=>{
      if(snap.exists()){const d=snap.data();if(d.startedAt){setSession(d);setQueue(d.queue||[]);setServices(d.services||[]);}else{setSession(null);setQueue([]);setServices([]);}}
      else{setSession(null);setQueue([]);setServices([]);}
      setReady(true);
    });
    return()=>u();
  },[store.id]);

  const persist=async(nq,ns,fs)=>{
    await setDoc(sessionRef(store.id),{startedAt:fs||session?.startedAt||new Date().toISOString(),queue:nq??queue,services:ns??services,updatedAt:serverTimestamp()});
  };
  const closeDay=async()=>{
    // Ao encerrar o dia, quem ainda estiver na fila sai automaticamente —
    // isso marca o ponto de saída de quem esqueceu de encerrar o expediente.
    const closedAt=new Date().toISOString();
    const closedQueue=queue.map(p=>{
      if(p.status==="done")return p;
      const breaks=(p.breaks||[]).map((b,i)=>i===p.breaks.length-1&&!b.end?{...b,end:closedAt}:b);
      return{...p,status:"done",exitTime:p.exitTime||closedAt,breaks};
    });
    await setDoc(histDayRef(store.id,uid()),{startedAt:session?.startedAt||new Date().toISOString(),closedAt,queue:closedQueue,services,demands});
    await setDoc(sessionRef(store.id),{startedAt:null,queue:[],services:[],updatedAt:serverTimestamp()});
    await setDoc(demandsRef(store.id),{items:[],updatedAt:serverTimestamp()});
    // avisa a planilha: ao encerrar o expediente ela é salva (cópia) na pasta do Drive
    enqueueSync("fechamento",`${store.id}-${ymdLocal(new Date())}`,{acao:"fechar_dia",loja:store.name,data:ymdLocal(new Date()),data_hora:ymdhmLocal(new Date())});
    setSession(null);setQueue([]);setServices([]);setConfClose(false);setView("queue");setCurSvc(null);setDemands([]);
  };

  // Cadastro central das tarefas fixas (definido pela Supervisão, igual para todas
  // as lojas). Sem cadastro salvo, vale o checklist padrão.
  useEffect(()=>{
    const u=onSnapshot(fixedTasksRef(),snap=>{
      const items=snap.exists()&&Array.isArray(snap.data().items)?snap.data().items:DEFAULT_FIXED_TASKS;
      setFixedTpl(items);setTplReady(true);setTaskErr(e=>({...e,read:false}));
    },err=>{
      // Se o cadastro não puder ser lido (regras do Firebase, rede), a loja NÃO pode
      // ficar sem tarefas: cai no checklist padrão em vez de esperar para sempre.
      console.error("tarefasFixas:",err);
      setFixedTpl(DEFAULT_FIXED_TASKS);setTplReady(true);setTaskErr(e=>({...e,read:true}));
    });
    return()=>u();
  },[]);

  // Mantém o checklist fixo do dia em sincronia com o cadastro: cria as tarefas
  // assim que o dia começa e acompanha inclusões/edições/remoções feitas pela
  // Supervisão no meio do dia. A conclusão fica no doc desta loja, então o que uma
  // loja marca nunca altera as demais. As dependências incluem demands/fixedTpl
  // para o efeito sempre reavaliar (corrida entre fila e carga das demandas).
  useEffect(()=>{
    if(!session?.startedAt||!demandsReady||!tplReady)return;
    const sellerEntries=(queue||[]).filter(p=>p.sells!==false&&p.entryTime).map(p=>p.entryTime).sort();
    const openIso=(sellerEntries[0]&&new Date(sellerEntries[0])-new Date(session.startedAt)>60000)?sellerEntries[0]:session.startedAt;
    const synced=syncFixedDemands(demands,openIso,store.name,fixedTpl,new Date());
    if(synced){
      setDemands(synced);
      setDoc(demandsRef(store.id),{items:synced,updatedAt:serverTimestamp()})
        .then(()=>setTaskErr(e=>e.write?{...e,write:false}:e))
        .catch(err=>{console.error("demands:",err);setTaskErr(e=>({...e,write:true}));});
    }
  },[session?.startedAt,demandsReady,tplReady,demands,fixedTpl,queue.length]);

  // Dia anterior não encerrado: a fila continua aberta com a data de ontem, então as
  // tarefas e prazos são os daquele dia e o checklist de hoje não nasce.
  const staleDay=!!session?.startedAt&&new Date(session.startedAt).toDateString()!==now.toDateString();

  // Escalonamento automático: pendências vencidas passam para a
  // responsável e para a supervisão (spec v3, §4).
  useEffect(()=>{
    if(demands.some(d=>d.status==="PENDENTE"&&new Date(d.dueAt)<now)){
      const upd=demands.map(d=>d.status==="PENDENTE"&&new Date(d.dueAt)<now?{...d,status:"ESCALADA"}:d);
      setDemands(upd);
      setDoc(demandsRef(store.id),{items:upd,updatedAt:serverTimestamp()});
    }
  },[now]);

  const persistDemands=async(items)=>{
    await setDoc(demandsRef(store.id),{items,updatedAt:serverTimestamp()});
  };

  const openTask=(d)=>{setActiveTask(d);setTaskNote("");setTaskWho("");};
  const closeTask=()=>setActiveTask(null);

  const completeTask=async()=>{
    if(!activeTask||!taskWho)return;
    // Nada passa por aprovação da Supervisão — a loja marca como
    // realizada e a tarefa fecha na hora, com pontuação já definitiva.
    const completedAt=new Date();
    const onTime=completedAt<=new Date(activeTask.dueAt);
    const qualityBonus=taskNote.trim()?TASK_SCORE.QUALITY_BONUS:0;
    const status=onTime?"CONCLUIDA_NO_PRAZO":"CONCLUIDA_ATRASADA";
    const base=activeTask.points||TASK_POINTS.AVULSA;
    const points=(onTime?base:Math.round(base*TASK_SCORE.LATE_RATIO))+qualityBonus;

    let updated=demands.map(d=>d.id===activeTask.id?{...d,status,note:taskNote,pointsAwarded:points,completedBy:taskWho,completedAt:completedAt.toISOString()}:d);

    if(status==="CONCLUIDA_NO_PRAZO"&&activeTask.type!=="AVULSA"&&!taskBonus[activeTask.type]){
      const typeItems=updated.filter(d=>d.type===activeTask.type);
      if(typeItems.every(d=>d.status==="CONCLUIDA_NO_PRAZO")){
        updated=updated.map(d=>d.id===activeTask.id?{...d,pointsAwarded:d.pointsAwarded+TASK_SCORE.PERFECT}:d);
        setTaskBonus(b=>({...b,[activeTask.type]:true}));
      }
    }

    setDemands(updated);await persistDemands(updated);setActiveTask(null);
  };

  const aq=()=>[...queue].filter(p=>p.status!=="done"&&p.sells!==false).sort((a,b)=>{
    if(a.status==="serving")return -1;if(b.status==="serving")return 1;
    if(a.status==="absent"&&b.status!=="absent")return 1;if(b.status==="absent"&&a.status!=="absent")return -1;
    return a.order-b.order;
  });
  const dq=()=>queue.filter(p=>p.status==="done");
  // Equipe de apoio (ex.: escritório): registra ponto, mas não entra na fila de vez.
  const sq=()=>queue.filter(p=>p.status!=="done"&&p.sells===false);
  const np=()=>aq().find(p=>p.status==="waiting");
  const tSvc=services.length,tSales=services.filter(s=>s.isSale).length;
  const conv=tSvc>0?Math.round((tSales/tSvc)*100):0;

  const rosterAvail=()=>roster.filter(m=>!queue.some(p=>p.status!=="done"&&p.name===m.name));
  const addPerson=async()=>{
    const member=roster.find(m=>m.id===addPersonId);if(!member)return;
    const nq=[...queue,{id:uid(),name:member.name,status:"waiting",entryTime:new Date().toISOString(),breaks:[],exitTime:null,order:queue.filter(p=>p.status!=="done").length,sells:member.sells!==false}];
    setQueue(nq);await persist(nq,null,session?.startedAt||new Date().toISOString());setAddPersonId("");setShowAdd(false);
  };
  const newCustomer=async()=>{
    const next=aq().find(p=>p.status==="waiting");if(!next||curSvc)return;
    const sv={id:uid(),salespersonId:next.id,salespersonName:next.name,startTime:new Date().toISOString()};
    setCurSvc(sv);const nq=queue.map(p=>p.id===next.id?{...p,status:"serving"}:p);
    setQueue(nq);await persist(nq,null);
  };
  const resolve=(id,detail="")=>{
    const m=MAIN_OUTCOMES.find(o=>o.id===id);if(m)return{id,label:m.label,isSale:m.isSale};
    const s=SUB_OUTCOMES.find(o=>o.id===id);if(!s)return{id,label:id,isSale:false};
    return{id,label:detail?`${s.label}: ${detail}`:s.label,isSale:false};
  };
  const finishSvc=async(oId,detail="")=>{
    if(!curSvc)return;
    const{label,isSale}=resolve(oId,detail);
    const finishedSvc={...curSvc,endTime:new Date().toISOString(),outcome:oId,outcomeLabel:label,isSale,detail};
    const ns=[...services,finishedSvc];
    const mo=Math.max(...queue.filter(q=>q.status!=="done").map(q=>q.order),0);
    const nq=queue.map(p=>p.id===curSvc.salespersonId?{...p,status:"waiting",order:mo+1}:p);
    setQueue(nq);setServices(ns);setCurSvc(null);setStep("main");setSubD("");await persist(nq,ns);
    // O atendimento continua registrado como não-venda no dia de hoje; a
    // reserva é um registro à parte, ligada a ele por originalServiceId.
    if(oId==="reservou")openNewReservation(finishedSvc);
    // Perdeu a venda por falta de peça/tamanho/cor: abre na hora o pedido
    // para a Logística verificar transferência ou mandar comprar.
    if(LOGISTICS_TRIGGER_OUTCOMES.includes(oId))openLogisticsRequest(finishedSvc,oId);
  };

  // ── Logística — falta de peça/tamanho/cor ───────────────────────
  const openLogisticsRequest=(finishedSvc,oId)=>{
    const sub=SUB_OUTCOMES.find(o=>o.id===oId);
    setLogModal({
      originalServiceId:finishedSvc.id, sellerName:finishedSvc.salespersonName,
      motivo:oId, motivoLabel:sub?.label||oId, reference:"", desired:"", note:"", cor:"", tamanho:"", tamanhoOutro:"",
    });
  };
  const logTamFinal=()=>logModal?(logModal.tamanho==="outro"?(logModal.tamanhoOutro||"").trim():(logModal.tamanho||"")):"";
  const logModalValid=()=>!!logModal&&!!logModal.reference.trim()&&(logModal.motivo!=="sem_tamanho"||(!!(logModal.cor||"").trim()&&!!logTamFinal()));
  const updateLogModal=(field,val)=>setLogModal(m=>({...m,[field]:val}));
  const closeLogModal=()=>setLogModal(null);
  const submitLogisticsRequest=async()=>{
    if(!logModal||!logModalValid()||logSaving)return;
    setLogSaving(true);
    try{
      const isST=logModal.motivo==="sem_tamanho";
      let desired=logModal.desired,extra={};
      if(isST){
        const idReg=genIdRegistro();
        const tam=logTamFinal();
        desired=`${logModal.cor.trim()} / ${tam}`;
        const row={id_registro:idReg,loja:store.name,vendedora:logModal.sellerName,data_hora:ymdhmLocal(new Date()),referencia:logModal.reference.trim(),cor:logModal.cor.trim(),tamanho:tam};
        enqueueSync("semtamanho",idReg,row); // fila local primeiro: funciona offline
        extra={id_registro:idReg,cor:row.cor,tamanho:tam};
      }
      await createLogisticsRequest({
        storeId:store.id,storeName:store.name,sellerName:logModal.sellerName,originalServiceId:logModal.originalServiceId,
        motivo:logModal.motivo,motivoLabel:logModal.motivoLabel,reference:logModal.reference,desired,note:logModal.note,
        createdBy:logModal.sellerName,extra,
      });
      setLogModal(null);
    }finally{setLogSaving(false);}
  };

  // ── Reservas de clientes ──────────────────────────────────────
  const blankResItem=()=>({sku:"",productName:"",brand:"",color:"",size:"",qty:1,unitPrice:"",discount:"",notes:""});
  const openNewReservation=(originalSvc=null)=>{
    const def=new Date(Date.now()+DEFAULT_RESERVATION_DAYS*86400000);
    const defStr=`${def.getFullYear()}-${String(def.getMonth()+1).padStart(2,"0")}-${String(def.getDate()).padStart(2,"0")}T${String(def.getHours()).padStart(2,"0")}:${String(def.getMinutes()).padStart(2,"0")}`;
    setResDraft({
      originalServiceId:originalSvc?.id||null,
      sellerName:originalSvc?.salespersonName||"",
      customerName:"",customerPhone:"",contactAuthorized:false,preferredContact:"whatsapp",
      customerNeed:"",notes:"",items:[blankResItem()],
      expectedReturnAt:defStr,expiresAt:defStr,
      referencia:"",cor:"",tamanho:"",tamanhoOutro:"",dataRetirada:defStr.slice(0,10),
    });
    setResSavedInfo(null);setResPhoneWarning([]);setView("newReservation");
  };
  const updateResDraft=(field,val)=>setResDraft(d=>({...d,[field]:val}));
  const updateResItem=(i,field,val)=>setResDraft(d=>({...d,items:d.items.map((it,idx)=>idx===i?{...it,[field]:val}:it)}));
  const addResItem=()=>setResDraft(d=>({...d,items:[...d.items,blankResItem()]}));
  const removeResItem=(i)=>setResDraft(d=>({...d,items:d.items.length>1?d.items.filter((_,idx)=>idx!==i):d.items}));
  const checkResPhone=async()=>{
    if(!resDraft?.customerPhone)return;
    const found=await findActiveReservationsByPhone((normalizePhoneBR(resDraft.customerPhone)||resDraft.customerPhone).replace(/^\+55/,""),store.id);
    setResPhoneWarning(found.filter(r=>r.originalServiceId!==resDraft.originalServiceId));
  };
  const resTamanhoFinal=()=>resDraft?(resDraft.tamanho==="outro"?(resDraft.tamanhoOutro||"").trim():resDraft.tamanho):"";
  const resDraftValid=()=>!!(resDraft&&resDraft.customerName.trim()&&normalizePhoneBR(resDraft.customerPhone)
    &&resDraft.sellerName&&resDraft.referencia.trim()&&resDraft.cor.trim()&&resTamanhoFinal()
    &&resDraft.dataRetirada&&resDraft.dataRetirada>=ymdLocal(new Date()));
  const saveReservation=async()=>{
    if(!resDraftValid()||resSaving)return;
    setResSaving(true);
    const tel=normalizePhoneBR(resDraft.customerPhone);
    const tam=resTamanhoFinal();
    const [yy,mm,dd]=resDraft.dataRetirada.split("-").map(Number);
    const validItems=[{...blankResItem(),sku:resDraft.referencia.trim(),productName:resDraft.referencia.trim(),color:resDraft.cor.trim(),size:tam,qty:1}];
    try{
      const saved=await createReservation({
        storeId:store.id,storeName:store.name,sellerName:resDraft.sellerName,originalServiceId:resDraft.originalServiceId,
        customerName:firstName(resDraft.customerName),customerPhone:tel.slice(3),contactAuthorized:resDraft.contactAuthorized,
        preferredContact:resDraft.preferredContact,customerNeed:resDraft.customerNeed,notes:(resDraft.notes||"").slice(0,140),
        items:validItems,expectedReturnAt:new Date(yy,mm-1,dd,12,0,0).toISOString(),expiresAt:new Date(yy,mm-1,dd,23,59,0).toISOString(),
        createdBy:resDraft.sellerName,
        extra:{telefone:tel,referencia:resDraft.referencia.trim(),cor:resDraft.cor.trim(),tamanho:tam,data_retirada:resDraft.dataRetirada,observacao:resDraft.notes||""},
      });
      setResSavedInfo(saved);
    }finally{setResSaving(false);}
  };
  const openResDetail=(r)=>{setResDetail(r);setView("reservationDetail");};
  const liveResDetail=()=>resDetail?(reservations.find(r=>r.id===resDetail.id)||resDetail):null;

  const openResAction=(kind,init={})=>{setResActionModal(kind);setResActionState(init);};
  const closeResAction=()=>{setResActionModal(null);setResActionState({});};

  const submitRegistrarContato=async()=>{
    const r=liveResDetail();if(!r||!resActionState.type)return;
    await addReservationContact(r.id,{type:resActionState.type,notes:resActionState.notes||"",createdBy:currentSeller()});
    closeResAction();
  };
  const submitRetirada=async()=>{
    const r=liveResDetail();if(!r||!resActionState.at)return;
    await registerReservationPickup(r.id,{at:new Date(resActionState.at).toISOString(),pickedUpBy:resActionState.pickedUpBy||"",notes:resActionState.notes||"",createdBy:currentSeller()});
    closeResAction();
  };
  const submitProrrogar=async()=>{
    const r=liveResDetail();if(!r||!resActionState.newExpiresAt||!resActionState.justification)return;
    await extendReservationDeadline(r.id,{newExpiresAt:new Date(resActionState.newExpiresAt).toISOString(),justification:resActionState.justification,createdBy:currentSeller()});
    closeResAction();
  };
  const submitRetornouSemCompra=async()=>{
    const r=liveResDetail();if(!r||!resActionState.reason)return;
    await markReservationReturnedNoSale(r.id,{reason:resActionState.reason,notes:resActionState.notes||"",createdBy:currentSeller()});
    closeResAction();
  };
  const submitCancelarPerder=async(outcome)=>{
    const r=liveResDetail();if(!r||!resActionState.reason)return;
    await cancelOrLoseReservation(r.id,{outcome,reason:resActionState.reason,notes:resActionState.notes||"",createdBy:currentSeller()});
    closeResAction();
  };
  const submitConverterIntegral=async()=>{
    const r=liveResDetail();if(!r)return;
    await convertReservationFull(r.id,{sellerName:resActionState.sellerName||currentSeller(),storeId:store.id,saleReference:resActionState.saleReference||"",notes:resActionState.notes||"",createdBy:currentSeller()});
    closeResAction();
  };
  const submitVendaParcial=async()=>{
    const r=liveResDetail();if(!r)return;
    const soldItems=(resActionState.items||[]).filter(it=>Number(it.qtySold)>0).map(it=>({itemId:it.itemId,qtySold:Number(it.qtySold),finalPrice:Number(it.finalPrice)}));
    if(soldItems.length===0)return;
    await convertReservationPartial(r.id,{soldItems,sellerName:resActionState.sellerName||currentSeller(),storeId:store.id,saleReference:resActionState.saleReference||"",notes:resActionState.notes||"",keepRemaining:!!resActionState.keepRemaining,createdBy:currentSeller()});
    closeResAction();
  };
  const currentSeller=()=>resActionState.sellerName||liveResDetail()?.currentResponsibleName||roster[0]?.name||"Loja";

  const editSvcFn=async(id,oId,detail="")=>{
    const{label,isSale}=resolve(oId,detail);
    const ns=services.map(s=>s.id===id?{...s,outcome:oId,outcomeLabel:label,isSale,detail}:s);
    setServices(ns);setEditSvc(null);setEditStep("main");setEditSubD("");await persist(null,ns);
  };
  const cancelSvc=async()=>{
    if(!curSvc)return;
    const nq=queue.map(p=>p.id===curSvc.salespersonId?{...p,status:"waiting"}:p);
    setQueue(nq);setCurSvc(null);setStep("main");setSubD("");await persist(nq,null);
  };
  const skipTurn=async(id)=>{
    const mo=Math.max(...queue.filter(q=>q.status!=="done").map(q=>q.order),0);
    const nq=queue.map(p=>p.id===id?{...p,order:mo+1}:p);setQueue(nq);await persist(nq,null);
  };
  const toggleAbs=async(id)=>{
    const p=queue.find(q=>q.id===id);if(!p)return;
    let nq;
    if(p.status==="absent"){
      const mo=Math.max(...queue.filter(q=>q.status!=="done").map(q=>q.order),0);
      nq=queue.map(q=>q.id===id?{...q,status:"waiting",order:mo+1,breaks:q.breaks.map((b,i)=>i===q.breaks.length-1?{...b,end:new Date().toISOString()}:b)}:q);
    }else{nq=queue.map(q=>q.id===id?{...q,status:"absent",breaks:[...q.breaks,{start:new Date().toISOString(),end:null}]}:q);}
    setQueue(nq);await persist(nq,null);
  };
  const endShift=async(id)=>{
    const nq=queue.map(p=>p.id===id?{...p,status:"done",exitTime:new Date().toISOString()}:p);
    setQueue(nq);setConfEnd(null);await persist(nq,null);
  };

  const SubGrid=({selected,onSelect,onConfirm})=>(
    <>
      <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
        {SUB_OUTCOMES.map(o=>{const sel=selected.startsWith(o.id+":");return(
          <button key={o.id} onClick={()=>{if(!o.detail)onConfirm(o.id,"");else onSelect(p=>p.startsWith(o.id+":")?"":o.id+":");}}
            style={{background:sel?VI.surfaceAlt:VI.cream,border:`1px solid ${sel?VI.terra:VI.border}`,borderRadius:10,
                    padding:"11px 8px",cursor:"pointer",fontFamily:"inherit",fontSize:12,color:VI.carvao,fontWeight:500,textAlign:"center"}}>
            {o.label}
          </button>
        );})}
      </div>
      {SUB_OUTCOMES.filter(o=>o.detail).map(o=>{
        if(!selected.startsWith(o.id+":"))return null;
        const dt=selected.slice(o.id.length+1);
        return(<div key={o.id} style={{marginTop:10}}>
          <Inp autoFocus value={dt} onChange={e=>onSelect(o.id+":"+e.target.value)} placeholder={o.detailLabel+"…"}/>
          <Btn variant="accent" style={{width:"100%"}} disabled={!dt.trim()} onClick={()=>onConfirm(o.id,dt.trim())}>Confirmar</Btn>
        </div>);
      })}
      {selected!==""&&!SUB_OUTCOMES.find(o=>o.detail&&selected.startsWith(o.id+":"))&&(()=>{
        const sId=selected.replace(":","");
        return <Btn variant="accent" style={{width:"100%",marginTop:10}} onClick={()=>onConfirm(sId,"")}>Confirmar</Btn>;
      })()}
    </>
  );

  if(!ready)return(<AppShell><div style={{padding:80,textAlign:"center"}}>
    <div style={{width:24,height:24,border:`2px solid ${VI.border}`,borderTopColor:VI.terra,borderRadius:"50%",animation:"spin .7s linear infinite",margin:"0 auto"}}/>
  </div></AppShell>);

  const subSuffix = (s)=>(
    <span style={{background:VI.surfaceAlt,padding:"1px 8px",borderRadius:20,fontSize:11,display:"inline-flex",alignItems:"center",gap:3}}>
      <Icon name="clock" size={11} color={VI.muted}/> {fmtClock(s)}
    </span>
  );

  if(!session?.startedAt)return(
    <AppShell>
      <Topbar title={store.name}
        sub={<><span style={{textTransform:"capitalize"}}>{fmtDate(now)}</span>{subSuffix(now)}</>}
        actions={<Btn variant="ghost" style={{display:"flex",alignItems:"center",gap:5}} onClick={onLogout}><Icon name="logout" size={13} color={VI.muted}/></Btn>}/>
      <div style={{textAlign:"center",padding:"64px 28px",color:VI.muted}}>
        <div style={{width:60,height:60,background:VI.surfaceAlt,borderRadius:14,display:"flex",alignItems:"center",justifyContent:"center",margin:"0 auto 18px"}}>
          <Icon name="sun" size={26} color={VI.terra}/>
        </div>
        <div style={{fontSize:18,fontWeight:600,color:VI.carvao,marginBottom:8}}>Pronta para começar</div>
        <div style={{fontSize:13,marginBottom:30,opacity:.7}}>O dia inicia com a primeira entrada.</div>
        <Btn variant="accent" style={{display:"inline-flex",alignItems:"center",gap:7,padding:"12px 26px"}} onClick={()=>{setAddPersonId("");setShowAdd(true);}}>
          <Icon name="plus" size={14} color="#fff"/> Registrar primeira entrada
        </Btn>
      </div>
      {showAdd&&<Modal onClose={()=>setShowAdd(false)}><MIcon name="user"/><h2 style={{fontSize:17,fontWeight:600,color:VI.carvao,marginBottom:5}}>Registrar entrada</h2><p style={{color:VI.muted,fontSize:13,marginBottom:18}}>Isso irá iniciar o dia de <strong>{store.name}</strong></p>
        {roster.length===0
          ?<p style={{color:VI.muted,fontSize:13,textAlign:"center",padding:"8px 0 18px"}}>Nenhuma vendedora cadastrada.<br/><span style={{fontSize:12,opacity:.7}}>Peça ao administrador para cadastrar a equipe desta loja.</span></p>
          :<select value={addPersonId} onChange={e=>setAddPersonId(e.target.value)} autoFocus
              style={{display:"block",width:"100%",background:VI.cream,border:`1px solid ${VI.border}`,borderRadius:8,padding:"11px 14px",fontSize:14,fontFamily:"inherit",marginBottom:12,cursor:"pointer",color:addPersonId?VI.carvao:VI.muted}}>
              <option value="">Selecione a vendedora</option>
              {rosterAvail().map(m=><option key={m.id} value={m.id}>{m.name}{m.sells===false?" (só ponto)":""}</option>)}
            </select>}
        <div style={{display:"flex",gap:8,justifyContent:"flex-end"}}><Btn variant="ghost" onClick={()=>setShowAdd(false)}>Cancelar</Btn><Btn variant="accent" disabled={!addPersonId} onClick={addPerson}>Iniciar o dia</Btn></div></Modal>}
    </AppShell>
  );

  const aqArr=aq(),dqArr=dq(),npObj=np(),sqArr=sq();

  const taskGroups={
    atrasadas:demands.filter(d=>d.status==="ATRASADA"||d.status==="ESCALADA"),
    pendentes:demands.filter(d=>d.status==="PENDENTE").sort((a,b)=>new Date(a.dueAt)-new Date(b.dueAt)),
    concluidas:demands.filter(d=>d.status==="CONCLUIDA_NO_PRAZO"||d.status==="CONCLUIDA_ATRASADA"),
  };
  const taskProgress=(type)=>{const items=demands.filter(d=>d.type===type);const done=items.filter(d=>d.status==="CONCLUIDA_NO_PRAZO"||d.status==="CONCLUIDA_ATRASADA").length;return{done,total:items.length};};
  const nextTask=taskGroups.pendentes[0]||null;
  const pointsToday=demands.reduce((s,d)=>s+(d.pointsAwarded||0),0);

  const resLive=reservations.map(r=>({...r,liveStatus:liveReservationStatus(r,now)}));
  const resCounts={
    ativas:resLive.filter(r=>RESERVATION_OPEN_STATUSES.includes(r.liveStatus)).length,
    venceHoje:resLive.filter(r=>r.liveStatus==="VENCE_HOJE").length,
    vencidas:resLive.filter(r=>r.liveStatus==="VENCIDA").length,
  };

  if(view==="reservations")return(<ReservationsCentral
    reservations={resLive} search={resSearch} setSearch={setResSearch}
    statusFilter={resStatusFilter} setStatusFilter={setResStatusFilter}
    onBack={()=>setView("queue")} onOpen={openResDetail} onNew={()=>openNewReservation(null)} onMine={()=>setView("myReservations")} storeName={store.name}/>);

  if(view==="myReservations")return(<MyReservations reservations={resLive} roster={roster} onBack={()=>setView("reservations")} onOpen={openResDetail} onNew={()=>openNewReservation(null)}
    onRetirou={(r,who)=>convertReservationFull(r.id,{sellerName:r.currentResponsibleName||who,storeId:store.id,createdBy:who})}
    onDesistiu={(r,who)=>cancelOrLoseReservation(r.id,{outcome:"CANCELADA",reason:"Cliente desistiu",createdBy:who})}
    onRemarcou={(r,date,who)=>rescheduleReservation(r.id,{newDate:date,createdBy:who})}/>);

  if(view==="newReservation")return(<NewReservationForm
    draft={resDraft} onChange={updateResDraft} onUpdateItem={updateResItem} onAddItem={addResItem} onRemoveItem={removeResItem}
    roster={roster} phoneWarning={resPhoneWarning} onCheckPhone={checkResPhone}
    saving={resSaving} valid={resDraftValid()} onSave={saveReservation}
    savedInfo={resSavedInfo} onOpenSaved={()=>openResDetail(resSavedInfo)}
    onNewAnother={()=>openNewReservation(null)} onBack={()=>setView(resDraft?.originalServiceId?"queue":"reservations")}/>);

  if(view==="reservationDetail"){
    const r=liveResDetail();
    if(!r)return(<AppShell><Topbar title="Reserva" actions={<Btn variant="ghost" onClick={()=>setView("reservations")}><Icon name="back" size={13} color={VI.muted}/>Reservas</Btn>}/><div style={{padding:40,textAlign:"center",color:VI.muted}}>Reserva não encontrada.</div></AppShell>);
    return(<ReservationDetail reservation={r} roster={roster} now={now} onBack={()=>setView("reservations")}
      actionModal={resActionModal} actionState={resActionState} openAction={openResAction} closeAction={closeResAction} setActionState={setResActionState}
      onRegistrarContato={submitRegistrarContato} onProrrogar={submitProrrogar} onRetornouSemCompra={submitRetornouSemCompra}
      onCancelar={()=>submitCancelarPerder("CANCELADA")} onPerder={()=>submitCancelarPerder("PERDIDA")}
      onConverterIntegral={submitConverterIntegral} onVendaParcial={submitVendaParcial} onRegistrarRetirada={submitRetirada} storeName={store.name}/>);
  }

  const STORE_NAV=[
    {id:"queue",label:"Fila",icon:"users"},
    {id:"report",label:"Relatório",icon:"chart"},
    {id:"tasks",label:"Tarefas",icon:"list",badge:taskGroups.atrasadas.length},
    {id:"reservations",label:"Reservas",icon:"bookmark",badge:resCounts.ativas,alert:resCounts.vencidas>0},
  ];

  return(<AppShell>
    <Topbar title={store.name}
      sub={<><span style={{textTransform:"capitalize"}}>{fmtDate(now)}</span>{subSuffix(now)}</>}
      actions={<>
        {view==="report"&&<><Btn variant="ghost" style={{display:"flex",alignItems:"center",gap:5}} onClick={()=>exportPDF(store.name,queue,services,session?.startedAt,demands)}><Icon name="print" size={13} color={VI.muted}/>PDF</Btn><Btn variant="success" style={{display:"flex",alignItems:"center",gap:5}} onClick={()=>setConfClose(true)}><Icon name="moon" size={13} color="#fff"/>Encerrar dia</Btn></>}
        {view==="queue"&&<Btn variant="accent" style={{display:"flex",alignItems:"center",gap:5}} onClick={()=>{setAddPersonId("");setShowAdd(true);}}><Icon name="plus" size={13} color="#fff"/>Entrada</Btn>}
        <Btn variant="ghost" style={{display:"flex",alignItems:"center",gap:5,padding:"9px 10px"}} onClick={onLogout}><Icon name="logout" size={13} color={VI.muted}/></Btn>
      </>}/>

    <div style={{display:"flex",gap:6,padding:"10px 22px",borderBottom:`1px solid ${VI.border}`,background:VI.surface,overflowX:"auto"}}>
      {STORE_NAV.map(t=>{
        const active=view===t.id;
        return(<button key={t.id} onClick={()=>setView(t.id)}
          style={{display:"flex",alignItems:"center",gap:5,padding:"7px 12px",borderRadius:8,
                  border:`1px solid ${t.alert?VI.red:active?VI.terra:VI.border}`,
                  background:active?`${VI.terra}12`:"transparent",
                  color:t.alert?VI.red:active?VI.terra:VI.muted,fontSize:12,fontWeight:active?600:500,
                  cursor:"pointer",fontFamily:"inherit",flexShrink:0,whiteSpace:"nowrap"}}>
          <Icon name={t.icon} size={13} color={t.alert?VI.red:active?VI.terra:VI.muted}/>
          {t.label}
          {t.badge>0&&<span style={{fontSize:10,fontWeight:700,background:t.alert?VI.red:VI.terra,color:"#fff",borderRadius:99,padding:"1px 6px",marginLeft:1}}>{t.badge}</span>}
        </button>);
      })}
    </div>

    {view!=="tasks"&&<StatsRow items={[{num:tSvc,label:"Atendimentos"},{num:tSales,label:"Vendas",color:VI.green},{num:`${conv}%`,label:"Conversão"},{num:aqArr.filter(p=>p.status==="waiting").length,label:"Na fila"}]}/>}
    {view==="tasks"&&<StatsRow items={[{num:taskGroups.pendentes.length,label:"Pendentes"},{num:taskGroups.atrasadas.length,label:"Atrasadas",color:taskGroups.atrasadas.length?VI.red:VI.carvao},{num:taskGroups.concluidas.length,label:"Concluídas",color:VI.green},{num:pointsToday,label:"Pontos hoje"}]}/>}

    <div style={{margin:"10px 22px 0",padding:"8px 12px",background:VI.surfaceAlt,borderRadius:8,fontSize:12,color:VI.muted,border:`1px solid ${VI.border}`}}>
      Dia iniciado às {fmtTime(session?.startedAt)}
    </div>

    {view==="queue"&&<>
      <div style={{padding:"14px 22px"}}>
        <button disabled={!npObj||!!curSvc} onClick={newCustomer}
          style={{display:"flex",alignItems:"center",justifyContent:"space-between",width:"100%",background:VI.carvao,
                  border:"none",borderRadius:12,padding:"16px 18px",color:VI.cream,cursor:npObj&&!curSvc?"pointer":"not-allowed",
                  opacity:npObj&&!curSvc?1:.35,fontFamily:"inherit",transition:"opacity .2s"}}>
          <span style={{fontSize:15,fontWeight:600}}>Novo Cliente</span>
          {curSvc&&<span style={{fontSize:12,color:VI.blush,background:`${VI.terra}30`,padding:"3px 12px",borderRadius:20}}>Em atendimento</span>}
          {npObj&&!curSvc&&<span style={{fontSize:12,color:VI.muted,display:"flex",alignItems:"center",gap:4}}><Icon name="chevR" size={12} color={VI.muted}/>{npObj.name}</span>}
          {!npObj&&!curSvc&&<span style={{fontSize:12,color:VI.muted}}>Fila vazia</span>}
        </button>
      </div>
      <div style={{padding:"0 22px"}}>
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:10}}>
          <span style={{fontSize:11,fontWeight:600,textTransform:"uppercase",letterSpacing:"0.06em",color:VI.muted}}>Fila de atendimento</span>
          <span style={{fontSize:11,background:VI.surfaceAlt,color:VI.muted,padding:"2px 8px",borderRadius:99,border:`1px solid ${VI.border}`}}>{aqArr.length}</span>
        </div>
        {aqArr.length===0&&<div style={{border:`1px dashed ${VI.border}`,borderRadius:12,padding:"32px 20px",textAlign:"center",background:`${VI.cream}60`}}>
          <Icon name="users" size={30} color={VI.border} sw={1}/>
          <p style={{fontSize:13,color:VI.muted,marginTop:10,fontWeight:500}}>Nenhuma funcionária na fila</p>
          <p style={{fontSize:11,color:VI.border,marginTop:4}}>Use "Entrada" para iniciar o expediente</p>
        </div>}
        <div style={{display:"flex",flexDirection:"column",gap:6}}>
          {aqArr.map((p,i)=><PersonCard key={p.id} person={p} position={i+1} isNext={p.id===npObj?.id} onSkip={()=>skipTurn(p.id)} onAbsent={()=>toggleAbs(p.id)} onEnd={()=>setConfEnd(p.id)}/>)}
        </div>
        {sqArr.length>0&&<><div style={{fontSize:11,fontWeight:600,textTransform:"uppercase",letterSpacing:"0.06em",color:VI.muted,margin:"20px 0 8px"}}>Apoio — só ponto (fora da fila de vez)</div><div style={{display:"flex",flexDirection:"column",gap:6}}>{sqArr.map(p=><PersonCard key={p.id} person={p} onAbsent={()=>toggleAbs(p.id)} onEnd={()=>setConfEnd(p.id)}/>)}</div></>}
        {dqArr.length>0&&<><div style={{fontSize:11,fontWeight:600,textTransform:"uppercase",letterSpacing:"0.06em",color:VI.border,margin:"20px 0 8px"}}>Expediente encerrado</div><div style={{display:"flex",flexDirection:"column",gap:6}}>{dqArr.map(p=><PersonCard key={p.id} person={p} done/>)}</div></>}
      </div>
    </>}

    {view==="report"&&<>
      <div style={{margin:"14px 22px 0",background:VI.greenBg,border:`1px solid ${VI.green}44`,borderRadius:10,padding:"12px 16px",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
        <div><div style={{fontWeight:600,color:VI.green,fontSize:13}}>Encerrar o dia</div><div style={{fontSize:11,color:VI.muted,marginTop:2}}>Salva no histórico e zera para amanhã</div></div>
        <Btn variant="success" style={{display:"flex",alignItems:"center",gap:5}} onClick={()=>setConfClose(true)}><Icon name="moon" size={13} color="#fff"/>Encerrar</Btn>
      </div>
      <ReportView services={services} queue={queue} tSvc={tSvc} tSales={tSales} conv={conv} demands={demands} onEdit={s=>{setEditSvc(s);setEditStep("main");setEditSubD("");}}/>
    </>}

    {view==="tasks"&&(staleDay||taskErr.read||taskErr.write)&&<div style={{margin:"12px 22px 0",background:VI.yellowBg,border:`1px solid ${VI.yellow}55`,borderRadius:10,padding:"10px 14px",fontSize:12,color:VI.carvao,lineHeight:1.5}}>
      {staleDay&&<div><strong>O dia de {fmtShort(session.startedAt)} não foi encerrado.</strong> As tarefas abaixo (e os prazos) são desse dia. Para gerar o checklist de hoje, encerre o dia em Relatório → Encerrar dia e inicie um novo.</div>}
      {taskErr.read&&<div>Não foi possível ler o cadastro de tarefas da Supervisão — usando o checklist padrão. Avise a Supervisão.</div>}
      {taskErr.write&&<div>Não foi possível salvar as tarefas no servidor (verifique a internet). Elas aparecem aqui, mas podem não chegar à Supervisão.</div>}
    </div>}
    {view==="tasks"&&<TasksPanel
      demands={demands} now={now} groups={taskGroups} progress={taskProgress}
      nextTask={nextTask} onOpenTask={openTask}/>}

    {showAdd&&<Modal onClose={()=>setShowAdd(false)}><MIcon name="user"/><h2 style={{fontSize:17,fontWeight:600,color:VI.carvao,marginBottom:5}}>Registrar entrada</h2><p style={{color:VI.muted,fontSize:13,marginBottom:18}}>Adicionar à fila de atendimento ou registrar o ponto da equipe de apoio</p>
      {roster.length===0
        ?<p style={{color:VI.muted,fontSize:13,textAlign:"center",padding:"8px 0 18px"}}>Nenhuma vendedora cadastrada.<br/><span style={{fontSize:12,opacity:.7}}>Peça ao administrador para cadastrar a equipe desta loja.</span></p>
        :<>
          <select value={addPersonId} onChange={e=>setAddPersonId(e.target.value)} autoFocus
            style={{display:"block",width:"100%",background:VI.cream,border:`1px solid ${VI.border}`,borderRadius:8,padding:"11px 14px",fontSize:14,fontFamily:"inherit",marginBottom:12,cursor:"pointer",color:addPersonId?VI.carvao:VI.muted}}>
            <option value="">Selecione a vendedora</option>
            {rosterAvail().map(m=><option key={m.id} value={m.id}>{m.name}{m.sells===false?" (só ponto)":""}</option>)}
          </select>
          {rosterAvail().length===0&&<p style={{color:VI.muted,fontSize:12,marginTop:-6,marginBottom:12}}>Todas as vendedoras cadastradas já estão na fila hoje.</p>}
        </>}
      <div style={{display:"flex",gap:8,justifyContent:"flex-end"}}><Btn variant="ghost" onClick={()=>setShowAdd(false)}>Cancelar</Btn><Btn variant="accent" disabled={!addPersonId} onClick={addPerson}>{roster.find(m=>m.id===addPersonId)?.sells===false?"Registrar ponto":"Entrar na fila"}</Btn></div></Modal>}

    {curSvc&&<Modal closeable={false}><MIcon name="bell"/><h2 style={{fontSize:17,fontWeight:600,color:VI.carvao,marginBottom:5}}>{step==="main"?"Resultado do atendimento":"Motivo da não venda"}</h2><p style={{color:VI.muted,fontSize:13,marginBottom:18}}>{curSvc.salespersonName} · {fmtTime(curSvc.startTime)}</p>
      {step==="main"&&<div style={{display:"flex",flexDirection:"column",gap:8}}>{MAIN_OUTCOMES.map(o=><button key={o.id} onClick={()=>o.id==="nao_vendeu"?setStep("sub"):finishSvc(o.id)} style={{background:o.isSale?VI.greenBg:VI.redBg,border:`1px solid ${o.color}44`,borderRadius:10,padding:"13px 16px",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"space-between",fontFamily:"inherit"}}><span style={{fontSize:14,color:VI.carvao,fontWeight:500}}>{o.label}</span><Icon name={o.isSale?"check":"x"} size={16} color={o.color}/></button>)}</div>}
      {step==="sub"&&<><SubGrid selected={subD} onSelect={setSubD} onConfirm={finishSvc}/><Btn variant="ghost" style={{width:"100%",marginTop:8,fontSize:12,display:"flex",alignItems:"center",justifyContent:"center",gap:5}} onClick={()=>{setStep("main");setSubD("");}}><Icon name="back" size={12} color={VI.muted}/>Voltar</Btn></>}
      <Btn variant="ghost" style={{width:"100%",marginTop:10,fontSize:12,display:"flex",alignItems:"center",justifyContent:"center",gap:5}} onClick={cancelSvc}><Icon name="x" size={12} color={VI.muted}/>Cancelar atendimento</Btn>
    </Modal>}

    {confEnd&&<Modal onClose={()=>setConfEnd(null)}><MIcon name="logout" color={VI.red} bg={VI.redBg}/><h2 style={{fontSize:17,fontWeight:600,color:VI.carvao,marginBottom:5}}>Encerrar expediente?</h2><p style={{color:VI.muted,fontSize:13,marginBottom:18}}>{queue.find(p=>p.id===confEnd)?.name} será removida da fila.</p><div style={{display:"flex",gap:8,justifyContent:"flex-end"}}><Btn variant="ghost" onClick={()=>setConfEnd(null)}>Cancelar</Btn><Btn variant="danger" onClick={()=>endShift(confEnd)}>Confirmar saída</Btn></div></Modal>}

    {confClose&&<Modal onClose={()=>setConfClose(false)}><MIcon name="moon" color={VI.green} bg={VI.greenBg}/><h2 style={{fontSize:17,fontWeight:600,color:VI.carvao,marginBottom:5}}>Encerrar o dia?</h2><p style={{color:VI.muted,fontSize:13,marginBottom:10}}>O relatório será salvo e a fila será zerada para amanhã.</p><div style={{background:VI.surfaceAlt,borderRadius:8,padding:"11px 13px",marginBottom:queue.filter(p=>p.status!=="done").length>0?10:18,fontSize:13,border:`1px solid ${VI.border}`}}><div style={{fontWeight:500}}>{tSvc} atendimentos · {tSales} vendas · {conv}% conversão</div><div style={{color:VI.muted,fontSize:11,marginTop:2}}>Iniciado às {fmtTime(session?.startedAt)}</div></div>{queue.filter(p=>p.status!=="done").length>0&&<div style={{background:VI.yellowBg,border:`1px solid ${VI.gold}44`,borderRadius:8,padding:"10px 13px",marginBottom:18,fontSize:12,color:VI.carvao}}>{queue.filter(p=>p.status!=="done").length} vendedora{queue.filter(p=>p.status!=="done").length>1?"s ainda":" ainda"} na fila — a saída dela{queue.filter(p=>p.status!=="done").length>1?"s":""} será marcada automaticamente agora.</div>}<div style={{display:"flex",gap:8,justifyContent:"flex-end"}}><Btn variant="ghost" onClick={()=>setConfClose(false)}>Cancelar</Btn><Btn variant="success" onClick={closeDay}>Confirmar encerramento</Btn></div></Modal>}

    {editSvc&&<Modal onClose={()=>{setEditSvc(null);setEditStep("main");setEditSubD("");}}><MIcon name="edit"/><h2 style={{fontSize:17,fontWeight:600,color:VI.carvao,marginBottom:5}}>Editar atendimento</h2><p style={{color:VI.muted,fontSize:12,marginBottom:16}}>{editSvc.salespersonName} · {fmtTime(editSvc.startTime)}<br/><span style={{color:editSvc.isSale?VI.green:VI.red}}>Atual: {editSvc.outcomeLabel}</span></p>
      {editStep==="main"&&<div style={{display:"flex",flexDirection:"column",gap:8}}>{MAIN_OUTCOMES.map(o=><button key={o.id} onClick={()=>o.id==="nao_vendeu"?setEditStep("sub"):editSvcFn(editSvc.id,o.id)} style={{background:o.isSale?VI.greenBg:VI.redBg,border:`1px solid ${o.color}44`,borderRadius:10,padding:"12px 14px",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"space-between",fontFamily:"inherit"}}><span style={{fontSize:13,color:VI.carvao,fontWeight:500}}>{o.label}</span><Icon name={o.isSale?"check":"x"} size={15} color={o.color}/></button>)}</div>}
      {editStep==="sub"&&<><SubGrid selected={editSubD} onSelect={setEditSubD} onConfirm={(id,d)=>editSvcFn(editSvc.id,id,d)}/><Btn variant="ghost" style={{width:"100%",marginTop:8,fontSize:12,display:"flex",alignItems:"center",justifyContent:"center",gap:5}} onClick={()=>{setEditStep("main");setEditSubD("");}}><Icon name="back" size={12} color={VI.muted}/>Voltar</Btn></>}
    </Modal>}

    {activeTask&&<Modal onClose={closeTask}>
      <MIcon name={DEMAND_TYPES[activeTask.type].icon} color={DEMAND_TYPES[activeTask.type].color} bg={DEMAND_TYPES[activeTask.type].bg}/>
      <h2 style={{fontSize:17,fontWeight:600,color:VI.carvao,marginBottom:5}}>{activeTask.title}</h2>
      {activeTask.sentBy&&<p style={{fontSize:11,color:VI.terra,fontWeight:600,textTransform:"uppercase",letterSpacing:".3px",marginBottom:8}}>
        enviada por {activeTask.sentBy}{activeTask.requestedAt&&` · ${fmtElapsed(activeTask.requestedAt,now)}`}
      </p>}
      <p style={{color:VI.muted,fontSize:13,marginBottom:10}}>{activeTask.description}</p>
      <p style={{color:VI.muted,fontSize:12,marginBottom:16,fontStyle:"italic"}}>{fmtCountdown(activeTask.dueAt,now)}</p>

      <div style={{fontSize:11,color:VI.muted,marginBottom:5,textTransform:"uppercase",letterSpacing:"0.05em"}}>Quem está concluindo?</div>
      {roster.length===0
        ?<p style={{color:VI.muted,fontSize:13,marginBottom:12}}>Nenhuma vendedora cadastrada nesta loja.<br/><span style={{fontSize:12,opacity:.7}}>Peça ao administrador para cadastrar a equipe.</span></p>
        :<select value={taskWho} onChange={e=>setTaskWho(e.target.value)} autoFocus
            style={{display:"block",width:"100%",background:VI.cream,border:`1px solid ${VI.border}`,borderRadius:8,padding:"11px 14px",fontSize:14,fontFamily:"inherit",marginBottom:12,cursor:"pointer",color:taskWho?VI.carvao:VI.muted}}>
            <option value="">Selecione a vendedora</option>
            {roster.map(m=><option key={m.id} value={m.name}>{m.name}</option>)}
          </select>}

      <Inp placeholder="Observação (opcional)" value={taskNote} onChange={e=>setTaskNote(e.target.value)}/>

      <div style={{display:"flex",gap:8,justifyContent:"flex-end"}}>
        <Btn variant="ghost" onClick={closeTask}>Cancelar</Btn>
        <Btn variant="success" style={{display:"flex",alignItems:"center",gap:6}} disabled={!taskWho} onClick={completeTask}>
          <Icon name="check" size={14} color="#fff"/> Marcar como concluída
        </Btn>
      </div>
    </Modal>}

    {logModal&&<Modal closeable={false}>
      <MIcon name="package"/>
      <h2 style={{fontSize:17,fontWeight:600,color:VI.carvao,marginBottom:5}}>Pedido para a Logística</h2>
      <p style={{color:VI.muted,fontSize:13,marginBottom:16}}>Motivo: <strong style={{color:VI.carvao}}>{logModal.motivoLabel}</strong> — a aux logística verifica agora se dá pra transferir de outra loja ou se precisa comprar.</p>
      <Inp autoFocus value={logModal.reference} onChange={e=>updateLogModal("reference",e.target.value)} placeholder="Referência da peça*"/>
      {logModal.motivo==="sem_tamanho"?<>
        <Inp value={logModal.cor||""} onChange={e=>updateLogModal("cor",e.target.value)} placeholder="Cor procurada*"/>
        <SizePicker tamanho={logModal.tamanho||""} outro={logModal.tamanhoOutro} onTamanho={v=>updateLogModal("tamanho",v)} onOutro={v=>updateLogModal("tamanhoOutro",v)}/>
      </>:<Inp value={logModal.desired} onChange={e=>updateLogModal("desired",e.target.value)} placeholder="Tamanho/cor pretendido (opcional)"/>}
      <Inp value={logModal.note} onChange={e=>updateLogModal("note",e.target.value)} placeholder="Observação (opcional)"/>
      <div style={{display:"flex",gap:8,justifyContent:"flex-end"}}>
        <Btn variant="ghost" onClick={closeLogModal}>Não enviar</Btn>
        <Btn variant="accent" style={{display:"flex",alignItems:"center",gap:6}} disabled={!logModalValid()||logSaving} onClick={submitLogisticsRequest}>
          <Icon name="package" size={14} color="#fff"/>{logSaving?"Enviando…":"Enviar para Logística"}
        </Btn>
      </div>
    </Modal>}
  </AppShell>);
}

function PersonCard({person:p,position,isNext,onSkip,onAbsent,onEnd,done}) {
  const cfg={
    waiting:p.sells===false
      ?{bar:VI.green,badge:"Presente",bg:VI.greenBg,col:VI.green}
      :{bar:isNext?VI.terra:VI.border,badge:isNext?"Próxima":`${position}ª`,bg:isNext?`${VI.terra}18`:VI.surfaceAlt,col:isNext?VI.terra:VI.muted},
    serving:{bar:VI.green,badge:"Atendendo",bg:VI.greenBg,col:VI.green},
    absent: {bar:VI.gold, badge:"Ausente",  bg:VI.yellowBg,col:VI.yellow},
    done:   {bar:VI.border,badge:`Saiu ${fmtTime(p.exitTime)}`,bg:VI.surfaceAlt,col:VI.muted},
  }[p.status]||{bar:VI.border,badge:`${position}ª`,bg:VI.surfaceAlt,col:VI.muted};
  return(
    <div style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:10,display:"flex",alignItems:"stretch",overflow:"hidden",opacity:done?.5:1}} className="fi">
      <div style={{width:3,flexShrink:0,background:cfg.bar}}/>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"11px 13px",gap:10,flex:1}}>
        <div style={{display:"flex",alignItems:"center",gap:9,flex:1,minWidth:0}}>
          <div style={{width:32,height:32,background:VI.surfaceAlt,borderRadius:7,flexShrink:0,display:"flex",alignItems:"center",justifyContent:"center",fontSize:11,fontWeight:600,color:VI.muted}}>
            {ini(p.name)}
          </div>
          <div>
            <div style={{fontSize:14,fontWeight:500,color:VI.carvao,whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis"}}>{p.name}</div>
            <div style={{fontSize:11,color:VI.muted,marginTop:1}}>Entrada {fmtTime(p.entryTime)}{p.breaks.length>0?` · ${p.breaks.length} pausa${p.breaks.length>1?"s":""}`:""}{p.sells===false?" · só ponto":""}</div>
          </div>
        </div>
        <div style={{display:"flex",alignItems:"center",gap:7,flexShrink:0}}>
          <span style={{fontSize:11,fontWeight:600,padding:"3px 9px",borderRadius:5,background:cfg.bg,color:cfg.col,whiteSpace:"nowrap"}}>{cfg.badge}</span>
          {!done&&<div style={{display:"flex",gap:2,borderLeft:`1px solid ${VI.border}`,paddingLeft:7}}>
            <button style={{background:"none",border:"none",cursor:"pointer",padding:5,borderRadius:5,display:"flex"}} onClick={onAbsent} title={p.status==="absent"?"Retornar":"Pausar"}>
              <Icon name={p.status==="absent"?"play":"pause"} size={13} color={p.status==="absent"?VI.green:VI.yellow}/>
            </button>
            {p.status==="waiting"&&<button style={{background:"none",border:"none",cursor:"pointer",padding:5,borderRadius:5,display:"flex"}} onClick={onSkip} title="Pular"><Icon name="skip" size={13} color={VI.muted}/></button>}
            <button style={{background:"none",border:"none",cursor:"pointer",padding:5,borderRadius:5,display:"flex"}} onClick={onEnd} title="Encerrar"><Icon name="x" size={13} color={VI.red}/></button>
          </div>}
        </div>
      </div>
    </div>
  );
}

function ReportView({services,queue,tSvc,tSales,conv,demands=[],onEdit}) {
  const nS=services.filter(s=>!s.isSale);
  const rC={};nS.forEach(s=>{rC[s.outcomeLabel]=(rC[s.outcomeLabel]||0)+1;});
  const sR=Object.entries(rC).sort((a,b)=>b[1]-a[1]);const mR=sR[0]?.[1]||1;
  const tDone=demands.filter(d=>d.status==="CONCLUIDA_NO_PRAZO"||d.status==="CONCLUIDA_ATRASADA");
  const tPend=demands.filter(d=>d.status==="PENDENTE").length;
  const tLate=demands.filter(d=>d.status==="ATRASADA"||d.status==="ESCALADA").length;
  const tPoints=tDone.reduce((a,d)=>a+(d.pointsAwarded||0),0);
  const pointsByPerson={};
  tDone.forEach(d=>{if(!d.completedBy)return;if(!pointsByPerson[d.completedBy])pointsByPerson[d.completedBy]={name:d.completedBy,tasks:0,points:0};pointsByPerson[d.completedBy].tasks++;pointsByPerson[d.completedBy].points+=d.pointsAwarded||0;});
  const sortedTaskPoints=Object.values(pointsByPerson).sort((a,b)=>b.points-a.points);
  return(<div style={{padding:"8px 22px 60px"}}>
    <div style={{display:"grid",gridTemplateColumns:"repeat(3,1fr)",gap:10,margin:"14px 0"}}>
      {[{n:tSvc,l:"Atendimentos",c:VI.carvao},{n:tSales,l:"Vendas",c:VI.green},{n:`${conv}%`,l:"Conversão",c:VI.carvao}].map((s,i)=>(
        <div key={i} style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,padding:"16px 14px",textAlign:"center"}}>
          <div style={{fontSize:30,fontWeight:700,color:s.c,letterSpacing:"-0.03em",lineHeight:1}}>{s.n}</div>
          <div style={{fontSize:10,color:VI.muted,textTransform:"uppercase",letterSpacing:"0.05em",marginTop:5}}>{s.l}</div>
        </div>
      ))}
    </div>
    {demands.length>0&&<RSection title="Tarefas do dia">
      <div style={{display:"flex",gap:18,marginBottom:sortedTaskPoints.length>0?16:0}}>
        {[{v:tDone.length,l:"Concluídas",c:VI.green},{v:tPend,l:"Pendentes",c:VI.carvao},{v:tLate,l:"Atrasadas",c:tLate?VI.red:VI.carvao},{v:tPoints,l:"Pontos",c:VI.terra}].map(({v,l,c})=>(
          <div key={l}><div style={{fontSize:20,fontWeight:700,color:c,letterSpacing:"-0.02em"}}>{v}</div><div style={{fontSize:10,color:VI.muted,textTransform:"uppercase"}}>{l}</div></div>
        ))}
      </div>
      {sortedTaskPoints.map((p,i)=>(
        <div key={p.name} style={{display:"flex",justifyContent:"space-between",alignItems:"center",borderBottom:i<sortedTaskPoints.length-1?`1px solid ${VI.border}`:"none",paddingBottom:8,marginBottom:8}}>
          <span style={{fontSize:13,color:VI.carvao}}>{p.name}</span>
          <span style={{fontSize:12}}><span style={{color:VI.muted}}>{p.tasks} tarefa{p.tasks!==1?"s":""}</span> <span style={{color:VI.terra,fontWeight:700}}>· {p.points} pts</span></span>
        </div>
      ))}
    </RSection>}
    <RSection title="Motivos de não venda">
      {sR.length===0?<p style={{color:VI.muted,fontSize:13,textAlign:"center"}}>Nenhum registro</p>
        :sR.map(([label,cnt])=>(
          <div key={label} style={{marginBottom:12}}>
            <div style={{display:"flex",justifyContent:"space-between",fontSize:13,marginBottom:5}}>
              <span style={{color:VI.carvao}}>{label}</span>
              <span style={{fontWeight:500,color:VI.carvao}}>{cnt} <span style={{color:VI.muted,fontWeight:400}}>({nS.length?Math.round((cnt/nS.length)*100):0}%)</span></span>
            </div>
            <div style={{height:4,background:VI.surfaceAlt,borderRadius:99,overflow:"hidden"}}>
              <div style={{height:"100%",width:`${(cnt/mR)*100}%`,background:VI.terra,borderRadius:99}}/>
            </div>
          </div>
        ))}
    </RSection>
    <RSection title="Funcionárias">
      {queue.length===0?<p style={{color:VI.muted,fontSize:13,textAlign:"center"}}>Nenhum registro</p>
        :queue.map((p,idx)=>{const ps=services.filter(s=>s.salespersonId===p.id);const pv=ps.filter(s=>s.isSale).length;return(
          <div key={p.id} style={{display:"flex",justifyContent:"space-between",alignItems:"center",borderBottom:idx<queue.length-1?`1px solid ${VI.border}`:"none",paddingBottom:10,marginBottom:10}}>
            <div style={{display:"flex",alignItems:"center",gap:9}}>
              <div style={{width:30,height:30,background:VI.surfaceAlt,borderRadius:7,display:"flex",alignItems:"center",justifyContent:"center",fontSize:10,fontWeight:600,color:VI.muted}}>{ini(p.name)}</div>
              <div>
                <div style={{fontWeight:500,fontSize:13,color:VI.carvao}}>{p.name}</div>
                <div style={{fontSize:11,color:VI.muted,marginTop:1}}>Entrada {fmtTime(p.entryTime)}{p.breaks.map((b,i)=>` · P${i+1}: ${fmtTime(b.start)}–${fmtTime(b.end)}`)}{p.exitTime&&` · Saída ${fmtTime(p.exitTime)}`}</div>
              </div>
            </div>
            {p.sells===false?<div style={{textAlign:"right",fontSize:12,color:VI.muted}}>só ponto</div>:<div style={{textAlign:"right",fontSize:13}}><div style={{color:VI.carvao}}>{ps.length} atend.</div><div style={{color:VI.green,fontWeight:500}}>{pv} vendas</div></div>}
          </div>
        );})}
    </RSection>
    <RSection title={`Histórico (${services.length})`}>
      {onEdit&&<p style={{color:VI.muted,fontSize:11,marginBottom:10,marginTop:-8}}>Clique em editar para alterar o resultado.</p>}
      {services.length===0?<p style={{color:VI.muted,fontSize:13,textAlign:"center"}}>Nenhum atendimento</p>
        :[...services].reverse().map(s=>(
          <div key={s.id} style={{display:"flex",gap:9,padding:"7px 0",borderBottom:`1px solid ${VI.border}`,alignItems:"center"}}>
            <span style={{fontSize:11,color:VI.muted,flexShrink:0,minWidth:36}}>{fmtTime(s.startTime)}</span>
            <span style={{fontSize:13,flex:1,color:VI.carvao}}>{s.salespersonName}</span>
            <span style={{fontSize:12,color:s.isSale?VI.green:VI.red,fontWeight:500,textAlign:"right"}}>{s.outcomeLabel}</span>
            {onEdit&&<button onClick={()=>onEdit(s)} style={{background:"none",border:`1px solid ${VI.border}`,borderRadius:5,padding:"3px 7px",color:VI.muted,fontSize:11,cursor:"pointer",fontFamily:"inherit",display:"flex",alignItems:"center",gap:3}}><Icon name="edit" size={10} color={VI.muted}/></button>}
          </div>
        ))}
    </RSection>
  </div>);
}
function TasksPanel({demands,now,groups,progress,nextTask,onOpenTask}) {
  const abertura=progress("ABERTURA"),fechamento=progress("FECHAMENTO");
  return(<div style={{padding:"14px 22px 60px"}}>
    <button disabled={!nextTask} onClick={()=>nextTask&&onOpenTask(nextTask)}
      style={{display:"flex",alignItems:"center",justifyContent:"space-between",width:"100%",background:VI.carvao,
              border:"none",borderRadius:12,padding:"16px 18px",color:VI.cream,cursor:nextTask?"pointer":"not-allowed",
              opacity:nextTask?1:.35,fontFamily:"inherit",transition:"opacity .2s",marginBottom:14}}>
      <span style={{fontSize:15,fontWeight:600}}>Realizar tarefa</span>
      {nextTask
        ?<span style={{fontSize:12,color:VI.blush,display:"flex",alignItems:"center",gap:4}}><Icon name="chevR" size={12} color={VI.blush}/>{nextTask.title}</span>
        :<span style={{fontSize:12,color:VI.muted}}>Nenhuma pendente</span>}
    </button>

    <div style={{display:"flex",gap:10,marginBottom:16}}>
      {[["Abertura",abertura,VI.gold],["Fechamento",fechamento,VI.terra]].map(([label,p,color])=>{
        const pct=p.total?Math.round((p.done/p.total)*100):0;
        return(<div key={label} style={{flex:1,background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,padding:"12px 14px"}}>
          <div style={{display:"flex",justifyContent:"space-between",fontSize:12,marginBottom:6}}>
            <span style={{color:VI.carvao,fontWeight:500}}>{label}</span><span style={{color:VI.muted}}>{p.done}/{p.total}</span>
          </div>
          <div style={{height:5,background:VI.surfaceAlt,borderRadius:99,overflow:"hidden"}}>
            <div style={{height:"100%",width:`${pct}%`,background:color,borderRadius:99,transition:"width .4s"}}/>
          </div>
        </div>);
      })}
    </div>

    {groups.atrasadas.length>0&&<TaskSection title="Atrasadas" items={groups.atrasadas} now={now} onOpen={onOpenTask}/>}
    <TaskSection title="Pendentes" items={groups.pendentes} now={now} onOpen={onOpenTask} empty="Nenhuma tarefa pendente"/>
    {groups.concluidas.length>0&&<TaskSection title="Concluídas hoje" items={groups.concluidas} now={now} dim/>}
  </div>);
}

function TaskSection({title,items,now,onOpen,dim,empty}) {
  return(<div style={{marginBottom:20,opacity:dim?.6:1}}>
    <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:10}}>
      <span style={{fontSize:11,fontWeight:600,textTransform:"uppercase",letterSpacing:"0.06em",color:VI.muted}}>{title}</span>
      <span style={{fontSize:11,background:VI.surfaceAlt,color:VI.muted,padding:"2px 8px",borderRadius:99,border:`1px solid ${VI.border}`}}>{items.length}</span>
    </div>
    {items.length===0&&empty&&<div style={{textAlign:"center",padding:"24px 0",color:VI.muted,fontSize:13}}>{empty}</div>}
    <div style={{display:"flex",flexDirection:"column",gap:6}}>
      {items.map(d=><TaskCard key={d.id} demand={d} now={now} onClick={onOpen?()=>onOpen(d):undefined}/>)}
    </div>
  </div>);
}

function TaskCard({demand,now,onClick}) {
  const meta=DEMAND_TYPES[demand.type],statusMeta=TASK_STATUS[demand.status];
  const showCountdown=demand.status==="PENDENTE"||demand.status==="ATRASADA"||demand.status==="ESCALADA";
  const done=demand.status==="CONCLUIDA_NO_PRAZO"||demand.status==="CONCLUIDA_ATRASADA";
  const who=done?`concluída por ${demand.completedBy}`:(demand.assignedTo?`responsável: ${demand.assignedTo}`:"aberta à equipe");
  return(
    <div onClick={onClick} className="fi"
      style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:10,display:"flex",alignItems:"stretch",overflow:"hidden",cursor:onClick?"pointer":"default"}}>
      <div style={{width:3,flexShrink:0,background:meta.color}}/>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"11px 13px",gap:10,flex:1}}>
        <div style={{display:"flex",alignItems:"center",gap:9,flex:1,minWidth:0}}>
          <div style={{width:32,height:32,background:meta.bg,borderRadius:7,flexShrink:0,display:"flex",alignItems:"center",justifyContent:"center"}}>
            <Icon name={meta.icon} size={15} color={meta.color}/>
          </div>
          <div style={{minWidth:0}}>
            <div style={{fontSize:14,fontWeight:500,color:VI.carvao,whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis"}}>
              {demand.title}
              {demand.sentBy&&<span style={{marginLeft:8,fontSize:10,color:VI.terra,fontWeight:600,textTransform:"uppercase",letterSpacing:".3px"}}>enviada por {demand.sentBy}</span>}
            </div>
            <div style={{fontSize:11,color:VI.muted,marginTop:1}}>
              {meta.label} · {who}
              {demand.requestedAt&&showCountdown&&` · ${fmtElapsed(demand.requestedAt,now)}`}
              {showCountdown&&` · ${fmtCountdown(demand.dueAt,now)}`}
            </div>
          </div>
        </div>
        <span style={{fontSize:11,fontWeight:600,padding:"3px 9px",borderRadius:5,background:statusMeta.bg,color:statusMeta.color,whiteSpace:"nowrap",flexShrink:0}}>{statusMeta.label}</span>
      </div>
    </div>
  );
}

// ── Reservas — Central, Novo formulário e Detalhe ──────────────────
function ResBadge({status}){
  const m=RESERVATION_STATUS[status]||RESERVATION_STATUS.ATIVA;
  return <span style={{fontSize:11,fontWeight:600,padding:"3px 9px",borderRadius:5,background:m.bg,color:m.color,whiteSpace:"nowrap"}}>{m.label}</span>;
}
const maskPhoneDisplay=(phone,hide)=>{
  if(!hide)return phone;
  const d=normalizePhone(phone);
  if(d.length<6)return phone;
  return `(${d.slice(0,2)}) ${d.slice(2,4)}***-**${d.slice(-2)}`;
};

// "Minhas reservas": lista por status, vencimentos de hoje em destaque e desfecho
// (Retirou / Remarcou / Desistiu). Telefone só com os 4 últimos dígitos.
const MY_FILTERS=[{id:"",label:"Todas"},{id:"aberta",label:"Abertas"},{id:"hoje",label:"Vencem hoje"},{id:"retirou",label:"Retiradas"},{id:"desistiu",label:"Desistiram"}];
function MyReservations({reservations,roster,onBack,onOpen,onNew,onRetirou,onDesistiu,onRemarcou}){
  const [who,setWho]=useState("");
  const [onlyMine,setOnlyMine]=useState(false);
  const [filter,setFilter]=useState("");
  const [remarkId,setRemarkId]=useState(null);
  const [remarkDate,setRemarkDate]=useState("");
  const [busy,setBusy]=useState(false);
  const today=ymdLocal(new Date());
  const rows=reservations.map(r=>{const row=reservaToRow(r);return{r,row,hoje:row.status==="aberta"&&row.data_retirada===today,atrasada:row.status==="aberta"&&row.data_retirada&&row.data_retirada<today};});
  const list=rows.filter(x=>{
    if(onlyMine&&who&&x.row.vendedora!==who)return false;
    if(filter==="hoje")return x.hoje;
    if(filter)return x.row.status===filter;
    return true;
  }).sort((a,b)=>(b.hoje-a.hoje)||String(a.row.data_retirada).localeCompare(String(b.row.data_retirada)));
  const act=async(fn)=>{if(!who||busy)return;setBusy(true);try{await fn();}finally{setBusy(false);}};
  const dtBR=d=>d?d.split("-").reverse().join("/"):"—";
  return(<AppShell>
    <Topbar title="Minhas reservas" sub={`${list.length} de ${rows.length}`} actions={<>
      <Btn variant="ghost" style={{display:"flex",alignItems:"center",gap:5}} onClick={onBack}><Icon name="back" size={13} color={VI.muted}/>Reservas</Btn>
      <Btn variant="accent" style={{display:"flex",alignItems:"center",gap:5}} onClick={onNew}><Icon name="plus" size={13} color="#fff"/>Nova</Btn></>}/>
    <div style={{padding:"14px 22px 40px"}}>
      <div style={{fontSize:11,color:VI.muted,marginBottom:5,textTransform:"uppercase",letterSpacing:"0.05em"}}>Quem está usando*</div>
      <select value={who} onChange={e=>setWho(e.target.value)} style={selStyle(!!who)}>
        <option value="">Selecione seu nome</option>
        {roster.map(m=><option key={m.id} value={m.name}>{m.name}</option>)}
      </select>
      <label style={{display:"flex",alignItems:"center",gap:8,fontSize:13,color:VI.carvao,marginBottom:12,cursor:"pointer"}}>
        <input type="checkbox" checked={onlyMine} onChange={e=>setOnlyMine(e.target.checked)}/>Mostrar só as minhas
      </label>
      <div style={{display:"flex",gap:6,flexWrap:"wrap",marginBottom:14}}>
        {MY_FILTERS.map(f=><button key={f.id} onClick={()=>setFilter(f.id)} style={{border:`1px solid ${filter===f.id?VI.terra:VI.border}`,background:filter===f.id?VI.terra:VI.surface,color:filter===f.id?"#fff":VI.carvao,borderRadius:20,padding:"6px 13px",fontSize:12,cursor:"pointer",fontFamily:"inherit"}}>{f.label}</button>)}
      </div>
      {list.length===0&&<div style={{textAlign:"center",padding:"30px 10px",color:VI.muted}}>Nenhuma reserva neste filtro.</div>}
      {list.map(({r,row,hoje,atrasada})=>(
        <div key={r.id} style={{background:hoje?VI.yellowBg:VI.surface,border:`1px solid ${hoje?VI.gold:VI.border}`,borderRadius:12,padding:"13px 16px",marginBottom:8}}>
          <div style={{display:"flex",justifyContent:"space-between",gap:10,cursor:"pointer"}} onClick={()=>onOpen(r)}>
            <div style={{minWidth:0}}>
              <div style={{fontWeight:600,fontSize:14,color:VI.carvao}}>{row.cliente_nome} <span style={{fontWeight:400,fontSize:12,color:VI.muted}}>· {last4(row.telefone)}</span></div>
              <div style={{fontSize:12,color:VI.muted,marginTop:2}}>{row.referencia} · {row.cor} · {row.tamanho}</div>
              <div style={{fontSize:11,color:VI.muted,marginTop:2}}>{row.vendedora} · {row.id_reserva.startsWith("RES-LEG")?r.reservationCode:row.id_reserva}</div>
            </div>
            <div style={{textAlign:"right",flexShrink:0}}>
              <div style={{fontSize:11,fontWeight:700,textTransform:"uppercase",color:row.status==="aberta"?"#2563eb":row.status==="retirou"?VI.green:VI.muted}}>{row.status}</div>
              <div style={{fontSize:12,color:hoje?VI.yellow:atrasada?VI.red:VI.carvao,fontWeight:hoje||atrasada?700:400,marginTop:3}}>{hoje?"HOJE · ":atrasada?"Atrasada · ":""}{dtBR(row.data_retirada)}</div>
            </div>
          </div>
          {row.status==="aberta"&&<div style={{marginTop:10}}>
            {remarkId===r.id?<div style={{display:"flex",gap:8,alignItems:"center",flexWrap:"wrap"}}>
              <input type="date" min={today} value={remarkDate} onChange={e=>setRemarkDate(e.target.value)} style={{background:VI.cream,border:`1px solid ${VI.border}`,borderRadius:8,padding:"8px 10px",fontSize:13,fontFamily:"inherit"}}/>
              <Btn variant="accent" disabled={!who||!remarkDate||remarkDate<today||busy} onClick={()=>act(async()=>{await onRemarcou(r,remarkDate,who);setRemarkId(null);setRemarkDate("");})}>Confirmar nova data</Btn>
              <Btn variant="ghost" onClick={()=>{setRemarkId(null);setRemarkDate("");}}>Cancelar</Btn>
            </div>:<div style={{display:"flex",gap:8,flexWrap:"wrap"}}>
              <Btn variant="success" disabled={!who||busy} onClick={()=>act(()=>onRetirou(r,who))}>Retirou</Btn>
              <Btn variant="ghost" disabled={!who||busy} onClick={()=>{setRemarkId(r.id);setRemarkDate("");}}>Remarcou</Btn>
              <Btn variant="ghost" style={{color:VI.red,borderColor:`${VI.red}55`}} disabled={!who||busy} onClick={()=>{if(window.confirm("Marcar como desistiu?"))act(()=>onDesistiu(r,who));}}>Desistiu</Btn>
            </div>}
            {!who&&<div style={{fontSize:11,color:VI.muted,marginTop:6}}>Selecione seu nome acima para alterar o status.</div>}
          </div>}
        </div>))}
    </div>
  </AppShell>);
}

function ReservationsCentral({reservations,search,setSearch,statusFilter,setStatusFilter,onBack,onOpen,onNew,onMine,storeName=""}){
  const [exportDay,setExportDay]=useState(()=>dayKey(new Date()));
  const [incOverdue,setIncOverdue]=useState(true);
  const q=search.trim().toLowerCase();
  const dayList=reservationsForDay(reservations,exportDay,incOverdue);
  const onTimeStats=returnOnTimeStats(reservations);
  const slug=(storeName||"loja").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/[^a-z0-9]+/g,"_");
  const filtered=reservations.filter(r=>{
    if(statusFilter&&r.liveStatus!==statusFilter)return false;
    if(!q)return true;
    const hay=[r.customerName,r.customerPhone,r.normalizedPhone,r.reservationCode,...(r.items||[]).map(it=>`${it.productName} ${it.sku}`)].join(" ").toLowerCase();
    return hay.includes(q);
  });
  const c={
    venceHoje:reservations.filter(r=>r.liveStatus==="VENCE_HOJE").length,
    vencidas:reservations.filter(r=>r.liveStatus==="VENCIDA").length,
    convertidas:reservations.filter(r=>r.liveStatus==="CONVERTIDA").length,
  };
  const chips=[{label:"Todas",val:""},{label:`Vence hoje (${c.venceHoje})`,val:"VENCE_HOJE"},{label:`Vencidas (${c.vencidas})`,val:"VENCIDA"},{label:`Convertidas (${c.convertidas})`,val:"CONVERTIDA"}];
  return(<AppShell>
    <Topbar title="Reservas" sub={`${reservations.length} reserva${reservations.length!==1?"s":""}`}
      actions={<>
        <Btn variant="ghost" style={{display:"flex",alignItems:"center",gap:5}} onClick={onBack}><Icon name="back" size={13} color={VI.muted}/>Fila</Btn>
        {onMine&&<Btn variant="ghost" style={{display:"flex",alignItems:"center",gap:5}} onClick={onMine}>Minhas reservas</Btn>}
        <Btn variant="accent" style={{display:"flex",alignItems:"center",gap:5}} onClick={onNew}><Icon name="plus" size={13} color="#fff"/>Nova reserva</Btn>
      </>}/>
    <div style={{padding:"14px 22px 0"}}>
      <div style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,padding:"12px 14px",marginBottom:12}}>
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:10,flexWrap:"wrap",marginBottom:8}}>
          <span style={{fontSize:11,fontWeight:600,textTransform:"uppercase",letterSpacing:"0.06em",color:VI.muted}}>Lista do dia — retornos combinados</span>
          <span style={{fontSize:11,color:VI.muted}}>{onTimeStats.base>0?`${onTimeStats.pct}% dos retornos no prazo (${onTimeStats.onTime}/${onTimeStats.base})`:"Sem retornos para medir ainda"}</span>
        </div>
        <div style={{display:"flex",alignItems:"center",gap:10,flexWrap:"wrap",marginBottom:10}}>
          <input type="date" value={exportDay} onChange={e=>setExportDay(e.target.value)} style={{background:VI.cream,border:`1px solid ${VI.border}`,borderRadius:7,padding:"8px 10px",color:VI.carvao,fontSize:13,fontFamily:"inherit"}}/>
          <label style={{display:"flex",alignItems:"center",gap:6,fontSize:12,color:VI.muted,cursor:"pointer"}}><input type="checkbox" checked={incOverdue} onChange={e=>setIncOverdue(e.target.checked)}/>Incluir em aberto de dias anteriores</label>
        </div>
        <div style={{display:"flex",alignItems:"center",gap:8,flexWrap:"wrap"}}>
          <span style={{fontSize:12,color:VI.carvao,flex:1}}>{dayList.length} reserva{dayList.length!==1?"s":""} na lista</span>
          <Btn variant="ghost" disabled={!dayList.length} style={{display:"flex",alignItems:"center",gap:5}} onClick={()=>exportReservationsCSV(dayList,`reservas_${slug}_${exportDay}.csv`)}><Icon name="list" size={12} color={VI.muted}/>Planilha (CSV)</Btn>
          <Btn variant="ghost" disabled={!dayList.length} style={{display:"flex",alignItems:"center",gap:5}} onClick={()=>exportReservationsPDF(dayList,{title:`Reservas e retornos${storeName?` — ${storeName}`:""}`,subtitle:`Retornos de ${fmtShort(exportDay+"T12:00:00")}${incOverdue?" + em aberto de dias anteriores":""}`})}><Icon name="print" size={12} color={VI.muted}/>PDF</Btn>
        </div>
      </div>
      <Inp value={search} onChange={e=>setSearch(e.target.value)} placeholder="Buscar por cliente, telefone, código ou produto…" style={{marginBottom:10}}/>
      <div style={{display:"flex",flexWrap:"wrap",gap:7,marginBottom:14}}>
        {chips.map(ch=>{const sel=statusFilter===ch.val;return(
          <button key={ch.label} onClick={()=>setStatusFilter(ch.val)} style={{background:sel?`${VI.terra}18`:"transparent",border:`1px solid ${sel?VI.terra:VI.border}`,borderRadius:20,padding:"5px 12px",color:sel?VI.terra:VI.muted,fontSize:12,cursor:"pointer",fontFamily:"inherit",fontWeight:sel?600:400}}>{ch.label}</button>
        );})}
      </div>
    </div>
    <div style={{padding:"0 22px 40px"}}>
      {filtered.length===0&&<div style={{textAlign:"center",padding:"40px 20px",color:VI.muted}}><Icon name="bookmark" size={30} color={VI.border} sw={1}/><p style={{marginTop:10}}>Nenhuma reserva encontrada.</p></div>}
      {filtered.map(r=>{
        const totalItems=(r.items||[]).reduce((a,it)=>a+it.reservedQuantity,0);
        return(<div key={r.id} onClick={()=>onOpen(r)}
          style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,padding:"13px 16px",marginBottom:7,cursor:"pointer",transition:"border-color .2s"}}
          onMouseEnter={e=>e.currentTarget.style.borderColor=VI.terra} onMouseLeave={e=>e.currentTarget.style.borderColor=VI.border}>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",gap:10,marginBottom:6}}>
            <div style={{minWidth:0}}>
              <div style={{fontWeight:600,fontSize:14,color:VI.carvao}}>{r.customerName}</div>
              <div style={{fontSize:11,color:VI.muted,marginTop:1}}>{r.reservationCode} · {last4(r.normalizedPhone||r.customerPhone)}</div>
            </div>
            <ResBadge status={r.liveStatus}/>
          </div>
          <div style={{fontSize:12,color:VI.muted,marginBottom:6}}>{totalItems} peça{totalItems!==1?"s":""} · {(r.items||[]).map(it=>it.productName).slice(0,2).join(", ")}{(r.items||[]).length>2?"…":""}</div>
          <div style={{display:"flex",justifyContent:"space-between",fontSize:11,color:VI.muted}}>
            <span>{r.currentResponsibleName} · retorno {fmtShort(r.expectedReturnAt)} {fmtTime(r.expectedReturnAt)}</span>
            <span style={{fontWeight:600,color:VI.carvao}}>R$ {r.estimatedTotal.toFixed(2)}</span>
          </div>
          {getReturnedAt(r)&&<div style={{fontSize:11,marginTop:4,color:new Date(getReturnedAt(r))<=returnDeadline(r)?VI.green:VI.yellow}}>Retirada/retorno em {fmtShort(getReturnedAt(r))} {fmtTime(getReturnedAt(r))} · {new Date(getReturnedAt(r))<=returnDeadline(r)?"no prazo":"fora do prazo"}</div>}
        </div>);
      })}
    </div>
  </AppShell>);
}


const selStyle=(has)=>({display:"block",width:"100%",background:VI.cream,border:`1px solid ${VI.border}`,borderRadius:8,padding:"11px 14px",fontSize:14,fontFamily:"inherit",marginBottom:12,cursor:"pointer",color:has?VI.carvao:VI.muted});
function SizePicker({tamanho,outro,onTamanho,onOutro}){
  return(<>
    <select value={tamanho} onChange={e=>onTamanho(e.target.value)} style={selStyle(!!tamanho)}>
      <option value="">Tamanho*</option>
      {TAMANHOS.map(t=><option key={t} value={t}>{t}</option>)}
      <option value="outro">outro</option>
    </select>
    {tamanho==="outro"&&<Inp value={outro||""} onChange={e=>onOutro(e.target.value)} placeholder="Qual tamanho?*"/>}
  </>);
}

function NewReservationForm({draft,onChange,onUpdateItem,onAddItem,onRemoveItem,roster,phoneWarning,onCheckPhone,saving,valid,onSave,savedInfo,onOpenSaved,onNewAnother,onBack}){
  if(!draft)return null;
  if(savedInfo){
    const msg=waMessage(savedInfo);
    return(<AppShell>
      <Topbar title="Reserva salva" actions={<Btn variant="ghost" style={{display:"flex",alignItems:"center",gap:5}} onClick={onBack}><Icon name="back" size={13} color={VI.muted}/>Fila</Btn>}/>
      <div style={{padding:"28px 22px 60px",textAlign:"center"}}>
        <div style={{width:56,height:56,background:VI.greenBg,borderRadius:14,display:"flex",alignItems:"center",justifyContent:"center",margin:"0 auto 16px"}}>
          <Icon name="check" size={24} color={VI.green}/>
        </div>
        <div style={{fontSize:18,fontWeight:600,color:VI.carvao,marginBottom:4}}>Reserva criada</div>
        <div style={{fontSize:13,color:VI.muted,marginBottom:18}}>Código <strong style={{color:VI.carvao}}>{savedInfo.reservationCode}</strong></div>
        <div style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,padding:16,textAlign:"left",marginBottom:16}}>
          <div style={{fontWeight:600,fontSize:14,color:VI.carvao,marginBottom:4}}>{savedInfo.customerName} · {savedInfo.customerPhone}</div>
          <div style={{fontSize:12,color:VI.muted,marginBottom:8}}>{savedInfo.items.map(it=>`${it.reservedQuantity}x ${it.productName}`).join(", ")}</div>
          <div style={{display:"flex",justifyContent:"space-between",fontSize:12,color:VI.muted}}><span>Válida até {fmtShort(savedInfo.expiresAt)} {fmtTime(savedInfo.expiresAt)}</span><strong style={{color:VI.carvao}}>R$ {savedInfo.estimatedTotal.toFixed(2)}</strong></div>
        </div>
        <div style={{background:VI.surfaceAlt,border:`1px solid ${VI.border}`,borderRadius:10,padding:12,textAlign:"left",marginBottom:18,fontSize:12,color:VI.muted,whiteSpace:"pre-wrap"}}>{msg}</div>
        <div style={{display:"flex",flexDirection:"column",gap:8}}>
          <Btn variant="accent" style={{display:"flex",alignItems:"center",justifyContent:"center",gap:6}} onClick={()=>{navigator.clipboard?.writeText(msg);}}><Icon name="copy" size={13} color="#fff"/>Copiar mensagem do WhatsApp</Btn>
          <Btn variant="ghost" onClick={onOpenSaved}>Abrir reserva</Btn>
          <Btn variant="ghost" onClick={onNewAnother}>Nova reserva</Btn>
          <Btn variant="ghost" onClick={onBack}>Voltar à fila</Btn>
        </div>
      </div>
    </AppShell>);
  }
  const totals=reservationTotals(draft.items.map(it=>({reservedQuantity:it.qty,finalUnitPrice:Math.max(0,(Number(it.unitPrice)||0)-(Number(it.discount)||0))})));
  return(<AppShell>
    <Topbar title="Nova reserva" sub="Cadastro rápido — menos de 1 minuto" actions={<Btn variant="ghost" style={{display:"flex",alignItems:"center",gap:5}} onClick={onBack}><Icon name="back" size={13} color={VI.muted}/>Voltar</Btn>}/>
    <div style={{padding:"14px 22px 100px"}}>
      <RSection title="Cliente">
        <Inp value={draft.customerName} onChange={e=>onChange("customerName",e.target.value)} placeholder="Primeiro nome da cliente*"/>
        <Inp value={draft.customerPhone} onChange={e=>onChange("customerPhone",e.target.value)} onBlur={onCheckPhone} placeholder="Telefone/WhatsApp com DDD*" inputMode="tel"/>
        {draft.customerPhone&&!normalizePhoneBR(draft.customerPhone)&&<div style={{fontSize:11,color:VI.red,marginTop:-8,marginBottom:10}}>Telefone inválido. Use DDD + número (ex.: 21 99999-8888).</div>}
        {draft.customerPhone&&normalizePhoneBR(draft.customerPhone)&&<div style={{fontSize:11,color:VI.muted,marginTop:-8,marginBottom:10}}>Será salvo como {normalizePhoneBR(draft.customerPhone)}</div>}
        {phoneWarning.length>0&&<div style={{background:VI.yellowBg,border:`1px solid ${VI.gold}44`,borderRadius:8,padding:"9px 12px",marginBottom:12,fontSize:12,color:VI.carvao}}>
          Este telefone já tem {phoneWarning.length} reserva{phoneWarning.length>1?"s":""} ativa{phoneWarning.length>1?"s":""} ({phoneWarning.map(r=>r.reservationCode).join(", ")}). Pode continuar se for uma nova reserva da mesma cliente.
        </div>}
        <label style={{display:"flex",alignItems:"center",gap:8,fontSize:13,color:VI.carvao,marginBottom:10,cursor:"pointer"}}>
          <input type="checkbox" checked={draft.contactAuthorized} onChange={e=>onChange("contactAuthorized",e.target.checked)}/>Autoriza contato pelo WhatsApp
        </label>
      </RSection>

      <RSection title="Peça reservada">
        <Inp value={draft.referencia} onChange={e=>onChange("referencia",e.target.value)} placeholder="Referência*"/>
        <Inp value={draft.cor} onChange={e=>onChange("cor",e.target.value)} placeholder="Cor*"/>
        <SizePicker tamanho={draft.tamanho} outro={draft.tamanhoOutro} onTamanho={v=>onChange("tamanho",v)} onOutro={v=>onChange("tamanhoOutro",v)}/>
      </RSection>

      <RSection title="Retorno">
        <div style={{fontSize:11,color:VI.muted,marginBottom:5,textTransform:"uppercase",letterSpacing:"0.05em"}}>Vendedora responsável*</div>
        <select value={draft.sellerName} onChange={e=>onChange("sellerName",e.target.value)}
          style={{display:"block",width:"100%",background:VI.cream,border:`1px solid ${VI.border}`,borderRadius:8,padding:"11px 14px",fontSize:14,fontFamily:"inherit",marginBottom:12,cursor:"pointer",color:draft.sellerName?VI.carvao:VI.muted}}>
          <option value="">Selecione</option>
          {roster.map(m=><option key={m.id} value={m.name}>{m.name}</option>)}
        </select>
        <div style={{fontSize:11,color:VI.muted,marginBottom:5,textTransform:"uppercase",letterSpacing:"0.05em"}}>Data de retirada*</div>
        <input type="date" min={ymdLocal(new Date())} value={draft.dataRetirada} onChange={e=>onChange("dataRetirada",e.target.value)} style={{width:"100%",background:VI.cream,border:`1px solid ${VI.border}`,borderRadius:8,padding:"11px 14px",color:VI.carvao,fontSize:14,fontFamily:"inherit",marginBottom:12,outline:"none",boxSizing:"border-box"}}/>
        <Inp value={draft.notes} maxLength={140} onChange={e=>onChange("notes",e.target.value.slice(0,140))} placeholder="Observação (opcional, até 140 caracteres)"/>
        <div style={{fontSize:10,color:VI.muted,textAlign:"right",marginTop:-8}}>{(draft.notes||"").length}/140</div>
      </RSection>
    </div>
    <div style={{position:"sticky",bottom:0,background:VI.surface,borderTop:`1px solid ${VI.border}`,padding:"12px 22px",boxShadow:"0 -4px 12px rgba(44,32,32,.05)"}}>
      <Btn variant="accent" style={{width:"100%",display:"flex",alignItems:"center",justifyContent:"center",gap:7}} disabled={!valid||saving} onClick={onSave}>
        <Icon name="bookmark" size={14} color="#fff"/>{saving?"Salvando…":"Salvar reserva"}
      </Btn>
    </div>
  </AppShell>);
}

function ReservationDetail({reservation:r,roster,now,onBack,actionModal,actionState,openAction,closeAction,setActionState,
  onRegistrarContato,onProrrogar,onRetornouSemCompra,onCancelar,onPerder,onConverterIntegral,onVendaParcial,onRegistrarRetirada,storeName}){
  const liveStatus=liveReservationStatus(r,now);
  const isOpen=RESERVATION_OPEN_STATUSES.includes(liveStatus);
  const isFinal=["CONVERTIDA","CANCELADA","PERDIDA"].includes(r.status);
  const hasPartialAlready=(r.items||[]).some(it=>it.remainingQuantity<it.reservedQuantity);
  const remainingItems=(r.items||[]).filter(it=>it.remainingQuantity>0);

  const openPartial=()=>openAction("partial",{
    sellerName:r.currentResponsibleName, saleReference:"", notes:"", keepRemaining:false,
    items:remainingItems.map(it=>({itemId:it.id,productName:it.productName,remainingQuantity:it.remainingQuantity,qtySold:it.remainingQuantity,finalPrice:it.finalUnitPrice})),
  });
  const updPartialItem=(i,field,val)=>setActionState(s=>({...s,items:s.items.map((it,idx)=>idx===i?{...it,[field]:val}:it)}));

  return(<AppShell>
    <Topbar title={r.customerName} sub={`${r.reservationCode} · ${r.storeName}`} actions={<Btn variant="ghost" style={{display:"flex",alignItems:"center",gap:5}} onClick={onBack}><Icon name="back" size={13} color={VI.muted}/>Reservas</Btn>}/>
    <div style={{padding:"14px 22px 60px"}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:14}}>
        <ResBadge status={liveStatus}/>
        <span style={{fontSize:12,color:VI.muted}}>{fmtCountdown(r.expiresAt,now)}</span>
      </div>

      <RSection title="Cliente">
        <div style={{fontSize:14,fontWeight:500,color:VI.carvao,marginBottom:3}}>{r.customerName}</div>
        <div style={{fontSize:13,color:VI.muted,display:"flex",alignItems:"center",gap:5}}><Icon name="phone" size={12} color={VI.muted}/>{r.customerPhone}{r.contactAuthorized&&<span style={{fontSize:10,background:VI.greenBg,color:VI.green,padding:"1px 7px",borderRadius:20,marginLeft:4}}>WhatsApp autorizado</span>}</div>
        {r.customerNeed&&<div style={{fontSize:12,color:VI.muted,marginTop:6}}>Necessidade: {r.customerNeed}</div>}
      </RSection>

      <RSection title={`Produtos (${(r.items||[]).reduce((a,it)=>a+it.reservedQuantity,0)} peças)`}>
        {(r.items||[]).map(it=>(
          <div key={it.id} style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",borderBottom:`1px solid ${VI.border}`,paddingBottom:8,marginBottom:8}}>
            <div>
              <div style={{fontSize:13,fontWeight:500,color:VI.carvao}}>{it.reservedQuantity}x {it.productName}</div>
              <div style={{fontSize:11,color:VI.muted,marginTop:2}}>{[it.sku,it.brand,it.color,it.size].filter(Boolean).join(" · ")||"—"}{it.remainingQuantity<it.reservedQuantity&&` · saldo: ${it.remainingQuantity}`}</div>
            </div>
            <div style={{textAlign:"right",fontSize:12,color:VI.muted,flexShrink:0}}>R$ {it.finalUnitPrice.toFixed(2)}<div style={{fontSize:10}}>{it.itemStatus}</div></div>
          </div>
        ))}
        <div style={{display:"flex",justifyContent:"space-between",fontSize:13,marginTop:6}}>
          <span style={{color:VI.muted}}>Estimado: R$ {r.estimatedTotal.toFixed(2)}</span>
          {r.convertedTotal>0&&<span style={{color:VI.green,fontWeight:600}}>Vendido: R$ {r.convertedTotal.toFixed(2)}</span>}
        </div>
      </RSection>

      <RSection title="Responsável e datas">
        <div style={{fontSize:13,color:VI.carvao,marginBottom:4}}>Responsável atual: <strong>{r.currentResponsibleName}</strong></div>
        {r.originalSellerName!==r.currentResponsibleName&&<div style={{fontSize:12,color:VI.muted,marginBottom:4}}>Atendimento original: {r.originalSellerName}</div>}
        <div style={{fontSize:12,color:VI.muted}}>Criada em {fmtShort(r.createdAt)} {fmtTime(r.createdAt)}</div>
        <div style={{fontSize:12,color:VI.muted}}>Retorno previsto: {fmtShort(r.expectedReturnAt)} {fmtTime(r.expectedReturnAt)}</div>
        <div style={{fontSize:12,color:VI.muted}}>Válida até: {fmtShort(r.expiresAt)} {fmtTime(r.expiresAt)}</div>
        {getReturnedAt(r)&&<div style={{fontSize:12,marginTop:4,fontWeight:600,color:new Date(getReturnedAt(r))<=returnDeadline(r)?VI.green:VI.yellow}}>Retorno efetivo: {fmtShort(getReturnedAt(r))} {fmtTime(getReturnedAt(r))} · {new Date(getReturnedAt(r))<=returnDeadline(r)?"dentro do prazo combinado":"fora do prazo combinado"}</div>}
        {r.notes&&<div style={{fontSize:12,color:VI.muted,marginTop:6,whiteSpace:"pre-wrap"}}>Obs: {r.notes}</div>}
      </RSection>

      {(r.pickups||[]).length>0&&<RSection title="Retiradas registradas">
        {r.pickups.slice().reverse().map(p=>(
          <div key={p.id} style={{fontSize:12,color:VI.muted,borderBottom:`1px solid ${VI.border}`,paddingBottom:6,marginBottom:6}}>
            <strong style={{color:VI.carvao}}>{fmtShort(p.at)} {fmtTime(p.at)}</strong>{p.pickedUpBy&&` · retirada por ${p.pickedUpBy}`} · registrado por {p.createdBy}
            {p.notes&&<div>{p.notes}</div>}
          </div>
        ))}
      </RSection>}

      {(r.contacts||[]).length>0&&<RSection title="Contatos registrados">
        {r.contacts.slice().reverse().map(c=>(
          <div key={c.id} style={{fontSize:12,color:VI.muted,borderBottom:`1px solid ${VI.border}`,paddingBottom:6,marginBottom:6}}>
            <strong style={{color:VI.carvao}}>{CONTACT_TYPES.find(t=>t.id===c.type)?.label||c.type}</strong> · {fmtShort(c.createdAt)} {fmtTime(c.createdAt)} · {c.createdBy}
            {c.notes&&<div>{c.notes}</div>}
          </div>
        ))}
      </RSection>}

      <RSection title="Histórico">
        {(r.history||[]).slice().reverse().map(h=>(
          <div key={h.id} style={{fontSize:12,color:VI.muted,borderBottom:`1px solid ${VI.border}`,paddingBottom:6,marginBottom:6}}>
            <strong style={{color:VI.carvao}}>{h.action}</strong> · {fmtShort(h.createdAt)} {fmtTime(h.createdAt)} · {h.createdBy}
            {h.justification&&<div>Motivo: {h.justification}</div>}
          </div>
        ))}
      </RSection>

      {!isFinal&&<div style={{display:"flex",flexDirection:"column",gap:8,marginTop:16}}>
        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
          <Btn variant="ghost" style={{display:"flex",alignItems:"center",justifyContent:"center",gap:5}} onClick={()=>{navigator.clipboard?.writeText(waMessage(r));}}><Icon name="copy" size={12} color={VI.muted}/>Copiar msg.</Btn>
          <Btn variant="ghost" style={{display:"flex",alignItems:"center",justifyContent:"center",gap:5}} onClick={()=>openAction("contato",{type:"",notes:""})}><Icon name="phone" size={12} color={VI.muted}/>Registrar contato</Btn>
        </div>
        <Btn variant="ghost" style={{display:"flex",alignItems:"center",justifyContent:"center",gap:5}} onClick={()=>openAction("pickup",{at:new Date(Date.now()-new Date().getTimezoneOffset()*60000).toISOString().slice(0,16),pickedUpBy:r.customerName,notes:""})}><Icon name="package" size={12} color={VI.muted}/>Registrar retirada</Btn>
        <Btn variant="ghost" style={{display:"flex",alignItems:"center",justifyContent:"center",gap:5}} onClick={()=>openAction("extend",{newExpiresAt:r.expiresAt?.slice(0,16),justification:""})}><Icon name="clock" size={12} color={VI.muted}/>Alterar data de validade</Btn>
        {!hasPartialAlready&&<Btn variant="success" style={{display:"flex",alignItems:"center",justifyContent:"center",gap:5}} onClick={()=>openAction("convert",{sellerName:r.currentResponsibleName,saleReference:"",notes:""})}><Icon name="check" size={13} color="#fff"/>Converter em venda (tudo)</Btn>}
        <Btn variant="dark" style={{display:"flex",alignItems:"center",justifyContent:"center",gap:5}} onClick={openPartial}><Icon name="package" size={13} color={VI.cream}/>Venda parcial</Btn>
        <Btn variant="ghost" style={{display:"flex",alignItems:"center",justifyContent:"center",gap:5}} onClick={()=>openAction("returned",{reason:"",notes:""})}><Icon name="x" size={12} color={VI.muted}/>Cliente retornou, mas não comprou</Btn>
        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
          <Btn variant="ghost" style={{color:VI.red,borderColor:`${VI.red}55`}} onClick={()=>openAction("cancel",{reason:"",notes:""})}>Cancelar</Btn>
          <Btn variant="ghost" style={{color:VI.red,borderColor:`${VI.red}55`}} onClick={()=>openAction("lose",{reason:"",notes:""})}>Marcar como perdida</Btn>
        </div>
      </div>}
    </div>

    {actionModal==="contato"&&<Modal onClose={closeAction}><MIcon name="phone"/><h2 style={{fontSize:17,fontWeight:600,color:VI.carvao,marginBottom:14}}>Registrar contato</h2>
      <div style={{display:"flex",flexWrap:"wrap",gap:7,marginBottom:14}}>
        {CONTACT_TYPES.map(t=><button key={t.id} onClick={()=>setActionState(s=>({...s,type:t.id}))} style={{background:actionState.type===t.id?`${VI.terra}18`:"transparent",border:`1px solid ${actionState.type===t.id?VI.terra:VI.border}`,borderRadius:20,padding:"6px 12px",color:actionState.type===t.id?VI.terra:VI.muted,fontSize:12,cursor:"pointer",fontFamily:"inherit"}}>{t.label}</button>)}
      </div>
      <Inp value={actionState.notes||""} onChange={e=>setActionState(s=>({...s,notes:e.target.value}))} placeholder="Observação (opcional)"/>
      <div style={{display:"flex",gap:8,justifyContent:"flex-end"}}><Btn variant="ghost" onClick={closeAction}>Cancelar</Btn><Btn variant="accent" disabled={!actionState.type} onClick={onRegistrarContato}>Salvar contato</Btn></div>
    </Modal>}

    {actionModal==="pickup"&&<Modal onClose={closeAction}><MIcon name="package"/><h2 style={{fontSize:17,fontWeight:600,color:VI.carvao,marginBottom:5}}>Registrar retirada</h2>
      <p style={{color:VI.muted,fontSize:13,marginBottom:14}}>A cliente voltou e levou a peça reservada. A venda continua sendo registrada em "Converter em venda".</p>
      <div style={{fontSize:11,color:VI.muted,marginBottom:5,textTransform:"uppercase",letterSpacing:"0.05em"}}>Data e hora da retirada</div>
      <input type="datetime-local" value={actionState.at||""} onChange={e=>setActionState(s=>({...s,at:e.target.value}))} style={{width:"100%",background:VI.cream,border:`1px solid ${VI.border}`,borderRadius:8,padding:"11px 14px",color:VI.carvao,fontSize:14,fontFamily:"inherit",marginBottom:12,outline:"none",boxSizing:"border-box"}}/>
      <Inp value={actionState.pickedUpBy||""} onChange={e=>setActionState(s=>({...s,pickedUpBy:e.target.value}))} placeholder="Retirada por (cliente ou outra pessoa)"/>
      <Inp value={actionState.notes||""} onChange={e=>setActionState(s=>({...s,notes:e.target.value}))} placeholder="Observação (opcional)"/>
      <div style={{display:"flex",gap:8,justifyContent:"flex-end"}}><Btn variant="ghost" onClick={closeAction}>Cancelar</Btn><Btn variant="accent" disabled={!actionState.at} onClick={onRegistrarRetirada}>Salvar retirada</Btn></div>
    </Modal>}

    {actionModal==="extend"&&<Modal onClose={closeAction}><MIcon name="clock"/><h2 style={{fontSize:17,fontWeight:600,color:VI.carvao,marginBottom:14}}>Alterar data de validade</h2>
      <input type="datetime-local" value={actionState.newExpiresAt||""} onChange={e=>setActionState(s=>({...s,newExpiresAt:e.target.value}))} style={{width:"100%",background:VI.cream,border:`1px solid ${VI.border}`,borderRadius:8,padding:"11px 14px",color:VI.carvao,fontSize:14,fontFamily:"inherit",marginBottom:12,outline:"none",boxSizing:"border-box"}}/>
      <Inp value={actionState.justification||""} onChange={e=>setActionState(s=>({...s,justification:e.target.value}))} placeholder="Justificativa*"/>
      <div style={{display:"flex",gap:8,justifyContent:"flex-end"}}><Btn variant="ghost" onClick={closeAction}>Cancelar</Btn><Btn variant="accent" disabled={!actionState.newExpiresAt||!actionState.justification} onClick={onProrrogar}>Salvar novo prazo</Btn></div>
    </Modal>}

    {actionModal==="returned"&&<Modal onClose={closeAction}><MIcon name="x" color={VI.red} bg={VI.redBg}/><h2 style={{fontSize:17,fontWeight:600,color:VI.carvao,marginBottom:14}}>Cliente retornou, mas não comprou</h2>
      <div style={{display:"flex",flexDirection:"column",gap:6,marginBottom:12}}>
        {LOSS_REASONS.map(reason=><button key={reason} onClick={()=>setActionState(s=>({...s,reason}))} style={{textAlign:"left",background:actionState.reason===reason?VI.surfaceAlt:"transparent",border:`1px solid ${actionState.reason===reason?VI.terra:VI.border}`,borderRadius:8,padding:"9px 12px",color:VI.carvao,fontSize:13,cursor:"pointer",fontFamily:"inherit"}}>{reason}</button>)}
      </div>
      <Inp value={actionState.notes||""} onChange={e=>setActionState(s=>({...s,notes:e.target.value}))} placeholder="Observação complementar (opcional)"/>
      <div style={{display:"flex",gap:8,justifyContent:"flex-end"}}><Btn variant="ghost" onClick={closeAction}>Cancelar</Btn><Btn variant="danger" disabled={!actionState.reason} onClick={onRetornouSemCompra}>Confirmar</Btn></div>
    </Modal>}

    {(actionModal==="cancel"||actionModal==="lose")&&<Modal onClose={closeAction}><MIcon name="x" color={VI.red} bg={VI.redBg}/><h2 style={{fontSize:17,fontWeight:600,color:VI.carvao,marginBottom:14}}>{actionModal==="cancel"?"Cancelar reserva":"Marcar como perdida"}</h2>
      <div style={{display:"flex",flexDirection:"column",gap:6,marginBottom:12}}>
        {CANCEL_REASONS.map(reason=><button key={reason} onClick={()=>setActionState(s=>({...s,reason}))} style={{textAlign:"left",background:actionState.reason===reason?VI.surfaceAlt:"transparent",border:`1px solid ${actionState.reason===reason?VI.terra:VI.border}`,borderRadius:8,padding:"9px 12px",color:VI.carvao,fontSize:13,cursor:"pointer",fontFamily:"inherit"}}>{reason}</button>)}
      </div>
      <Inp value={actionState.notes||""} onChange={e=>setActionState(s=>({...s,notes:e.target.value}))} placeholder="Observação (opcional)"/>
      <div style={{display:"flex",gap:8,justifyContent:"flex-end"}}><Btn variant="ghost" onClick={closeAction}>Voltar</Btn><Btn variant="danger" disabled={!actionState.reason} onClick={actionModal==="cancel"?onCancelar:onPerder}>Confirmar</Btn></div>
    </Modal>}

    {actionModal==="convert"&&<Modal onClose={closeAction}><MIcon name="check" color={VI.green} bg={VI.greenBg}/><h2 style={{fontSize:17,fontWeight:600,color:VI.carvao,marginBottom:5}}>Converter em venda</h2>
      <p style={{color:VI.muted,fontSize:13,marginBottom:14}}>Todos os {(r.items||[]).reduce((a,it)=>a+it.reservedQuantity,0)} itens reservados serão marcados como vendidos, pelo valor final combinado (R$ {r.estimatedTotal.toFixed(2)}).</p>
      <div style={{fontSize:11,color:VI.muted,marginBottom:5,textTransform:"uppercase",letterSpacing:"0.05em"}}>Vendedora que concluiu</div>
      <select value={actionState.sellerName||""} onChange={e=>setActionState(s=>({...s,sellerName:e.target.value}))} style={{display:"block",width:"100%",background:VI.cream,border:`1px solid ${VI.border}`,borderRadius:8,padding:"11px 14px",fontSize:14,fontFamily:"inherit",marginBottom:12,cursor:"pointer",color:VI.carvao}}>
        {roster.map(m=><option key={m.id} value={m.name}>{m.name}</option>)}
      </select>
      <Inp value={actionState.saleReference||""} onChange={e=>setActionState(s=>({...s,saleReference:e.target.value}))} placeholder="Número do cupom/venda no PDV (opcional)"/>
      <Inp value={actionState.notes||""} onChange={e=>setActionState(s=>({...s,notes:e.target.value}))} placeholder="Observação (opcional)"/>
      <div style={{display:"flex",gap:8,justifyContent:"flex-end"}}><Btn variant="ghost" onClick={closeAction}>Cancelar</Btn><Btn variant="success" onClick={onConverterIntegral}>Confirmar venda</Btn></div>
    </Modal>}

    {actionModal==="partial"&&<Modal onClose={closeAction}><MIcon name="package"/><h2 style={{fontSize:17,fontWeight:600,color:VI.carvao,marginBottom:14}}>Venda parcial</h2>
      {(actionState.items||[]).map((it,i)=>(
        <div key={it.itemId} style={{border:`1px solid ${VI.border}`,borderRadius:8,padding:10,marginBottom:8,background:VI.surfaceAlt}}>
          <div style={{fontSize:13,fontWeight:500,color:VI.carvao,marginBottom:6}}>{it.productName} <span style={{color:VI.muted,fontWeight:400}}>(saldo: {it.remainingQuantity})</span></div>
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
            <Inp type="number" min="0" max={it.remainingQuantity} value={it.qtySold} onChange={e=>updPartialItem(i,"qtySold",e.target.value)} placeholder="Qtd vendida" style={{marginBottom:0}}/>
            <Inp type="number" min="0" step="0.01" value={it.finalPrice} onChange={e=>updPartialItem(i,"finalPrice",e.target.value)} placeholder="Valor final unit." style={{marginBottom:0}}/>
          </div>
        </div>
      ))}
      <label style={{display:"flex",alignItems:"center",gap:8,fontSize:13,color:VI.carvao,margin:"6px 0 12px",cursor:"pointer"}}>
        <input type="checkbox" checked={!!actionState.keepRemaining} onChange={e=>setActionState(s=>({...s,keepRemaining:e.target.checked}))}/>Manter o saldo restante reservado
      </label>
      <div style={{fontSize:11,color:VI.muted,marginBottom:5,textTransform:"uppercase",letterSpacing:"0.05em"}}>Vendedora que concluiu</div>
      <select value={actionState.sellerName||""} onChange={e=>setActionState(s=>({...s,sellerName:e.target.value}))} style={{display:"block",width:"100%",background:VI.cream,border:`1px solid ${VI.border}`,borderRadius:8,padding:"11px 14px",fontSize:14,fontFamily:"inherit",marginBottom:12,cursor:"pointer",color:VI.carvao}}>
        {roster.map(m=><option key={m.id} value={m.name}>{m.name}</option>)}
      </select>
      <Inp value={actionState.saleReference||""} onChange={e=>setActionState(s=>({...s,saleReference:e.target.value}))} placeholder="Número do cupom/venda no PDV (opcional)"/>
      <Inp value={actionState.notes||""} onChange={e=>setActionState(s=>({...s,notes:e.target.value}))} placeholder="Observação (opcional)"/>
      <div style={{display:"flex",gap:8,justifyContent:"flex-end"}}><Btn variant="ghost" onClick={closeAction}>Cancelar</Btn><Btn variant="dark" onClick={onVendaParcial}>Confirmar</Btn></div>
    </Modal>}
  </AppShell>);
}

function AdminDashboard({onLogout}) {
  const [tab,setTab]=useState("overview");
  const [stores,setStores]=useState([]);
  const [sessions,setSessions]=useState({});
  const [demandsLive,setDemandsLive]=useState({});
  const [histories,setHistories]=useState({});
  const [detailStore,setDetailStore]=useState(null);
  const [detailRec,setDetailRec]=useState(null);
  const [histStore,setHistStore]=useState(null);
  const [dStores,setDStores]=useState([]);
  const [dFrom,setDFrom]=useState("");
  const [dTo,setDTo]=useState("");
  const [dData,setDData]=useState(null);
  const [dBusy,setDBusy]=useState(false);
  const [pStoreId,setPStoreId]=useState("");
  const [pName,setPName]=useState("");
  const [pFrom,setPFrom]=useState("");
  const [pTo,setPTo]=useState("");
  const [pResult,setPResult]=useState(null);
  const [pBusy,setPBusy]=useState(false);
  const [pZipBusy,setPZipBusy]=useState(false);
  const [pZipMsg,setPZipMsg]=useState("");
  const [editDay,setEditDay]=useState(null);
  const [editEntry,setEditEntry]=useState("");
  const [editExit,setEditExit]=useState("");
  const [editBreaks,setEditBreaks]=useState([]);
  const [editSaving,setEditSaving]=useState(false);
  const [allHist,setAllHist]=useState({});
  const [showAdd,setShowAdd]=useState(false);
  const [newName,setNewName]=useState("");
  const [newPin,setNewPin]=useState("");
  const [editSt,setEditSt]=useState(null);
  const [saving,setSaving]=useState(false);
  const [now,setNow]=useState(new Date());
  const [teamStore,setTeamStore]=useState(null);
  const [newMemberSells,setNewMemberSells]=useState(true);
  const [newMemberName,setNewMemberName]=useState("");
  const [reservations,setReservations]=useState([]);
  const [logistics,setLogistics]=useState([]);
  const [buyerName,setBuyerName]=useState("");
  const [showResolvedCompras,setShowResolvedCompras]=useState(false);
  const [editingFornecedor,setEditingFornecedor]=useState(null);
  const [editFornecedorValue,setEditFornecedorValue]=useState("");
  const [fornecedorFilter,setFornecedorFilter]=useState("");

  useEffect(()=>{const t=setInterval(()=>setNow(new Date()),30000);return()=>clearInterval(t);},[]);
  useEffect(()=>{const u=onSnapshot(collection(db,"stores"),snap=>{setStores(snap.docs.map(d=>({id:d.id,...d.data()})).sort((a,b)=>a.name.localeCompare(b.name)));});return()=>u();},[]);
  // Reservas — coleção única no topo (não por loja), então carregamos tudo aqui
  // e filtramos por loja/período no cliente (mesmo padrão do dashboard geral).
  useEffect(()=>{const u=onSnapshot(reservationsCol(),snap=>{setReservations(snap.docs.map(d=>d.data()));});return()=>u();},[]);
  // Logística/Compras — idem, coleção única no topo.
  useEffect(()=>{const u=onSnapshot(logisticsCol(),snap=>{setLogistics(snap.docs.map(d=>d.data()));});return()=>u();},[]);
  useEffect(()=>{if(stores.length===0)return;const us=stores.map(s=>onSnapshot(sessionRef(s.id),snap=>{setSessions(prev=>({...prev,[s.id]:snap.exists()?snap.data():{queue:[],services:[]}}));}));return()=>us.forEach(u=>u());},[stores]);
  useEffect(()=>{if(stores.length===0)return;const us=stores.map(s=>onSnapshot(demandsRef(s.id),snap=>{setDemandsLive(prev=>({...prev,[s.id]:snap.exists()?(snap.data().items||[]):[]}));}));return()=>us.forEach(u=>u());},[stores]);

  const loadHist=useCallback(async()=>{
    const data={};for(const s of stores){const snap=await getDocs(query(historyCol(s.id),orderBy("closedAt","desc")));data[s.id]=snap.docs.map(d=>({id:d.id,...d.data()}));}
    setHistories(data);setAllHist(data);
  },[stores]);
  useEffect(()=>{if(tab==="history"||tab==="dashboard"||tab==="ponto")loadHist();},[tab,loadHist]);

  const pRoster=stores.find(s=>s.id===pStoreId)?.roster||[];
  const runPontoZip=async()=>{
    if(!pFrom||!pTo||pZipBusy)return;
    setPZipBusy(true);setPZipMsg("Gerando PDFs…");
    try{
      const n=await exportAllPontoZip({stores,allHist,sessions,fromStr:pFrom,toStr:pTo,onProgress:c=>setPZipMsg(`Gerando PDFs… ${c}`)});
      setPZipMsg(n?`${n} PDF${n>1?"s":""} no ZIP baixado.`:"Nenhum registro de ponto no período.");
    }catch(e){setPZipMsg("Não foi possível gerar (verifique a conexão com a internet).");}
    finally{setPZipBusy(false);}
  };
  const runPonto=()=>{
    if(!pStoreId||!pName||!pFrom||!pTo)return;
    setPBusy(true);
    const from=new Date(pFrom+"T00:00:00"),to=new Date(pTo+"T23:59:59");
    const hist=allHist[pStoreId]||[];const cur=sessions[pStoreId];const allD=[...hist];
    if(cur?.startedAt){const sd=new Date(cur.startedAt);if(sd>=from&&sd<=to)allD.push({...cur,id:"current"});}
    const days=[];
    allD.forEach(day=>{
      const dd=new Date(day.startedAt);if(dd<from||dd>to)return;
      const p=(day.queue||[]).find(q=>q.name===pName);
      if(!p||!p.entryTime)return;
      const en=p.exitTime?new Date(p.exitTime):new Date();
      const tM=en-new Date(p.entryTime);
      const bM=(p.breaks||[]).reduce((a,b)=>{const bE=b.end?new Date(b.end):new Date();return a+(bE-new Date(b.start));},0);
      const workedMin=Math.round(Math.max(0,tM-bM)/60000);
      days.push({date:day.startedAt,entryTime:p.entryTime,exitTime:p.exitTime,breaks:p.breaks||[],workedMin,dayId:day.id,isCurrent:day.id==="current"});
    });
    days.sort((a,b)=>new Date(b.date)-new Date(a.date));
    const totalWorkedMin=days.reduce((a,d)=>a+d.workedMin,0);
    setPResult({days,totalWorkedMin,daysCount:days.length});
    setPBusy(false);
  };

  // Correção manual de ponto — para quando esquecem de marcar entrada,
  // saída ou o retorno de uma pausa.
  const toHM=iso=>iso?new Date(iso).toTimeString().slice(0,5):"";
  const openEditDay=(d)=>{
    setEditDay(d);
    setEditEntry(toHM(d.entryTime));
    setEditExit(toHM(d.exitTime));
    setEditBreaks(d.breaks.map(b=>({start:toHM(b.start),end:toHM(b.end)})));
  };
  const closeEditDay=()=>setEditDay(null);
  const addEditBreak=()=>setEditBreaks(b=>[...b,{start:"",end:""}]);
  const removeEditBreak=(i)=>setEditBreaks(b=>b.filter((_,idx)=>idx!==i));
  const updateEditBreak=(i,field,val)=>setEditBreaks(b=>b.map((br,idx)=>idx===i?{...br,[field]:val}:br));
  const saveEditDay=async()=>{
    if(!editDay)return;
    setEditSaving(true);
    const combineDT=(hm)=>{
      if(!hm)return null;
      const d=new Date(editDay.date);const[h,m]=hm.split(":").map(Number);
      d.setHours(h,m,0,0);return d.toISOString();
    };
    const newEntry=combineDT(editEntry)||editDay.entryTime;
    const newExit=combineDT(editExit);
    const newBreaks=editBreaks.map(b=>({start:combineDT(b.start),end:combineDT(b.end)})).filter(b=>b.start);

    if(editDay.isCurrent){
      const session=sessions[pStoreId];
      if(session){
        const nq=(session.queue||[]).map(p=>p.name===pName?{...p,entryTime:newEntry,exitTime:newExit,breaks:newBreaks}:p);
        await setDoc(sessionRef(pStoreId),{...session,queue:nq,updatedAt:serverTimestamp()});
      }
    }else{
      const day=(allHist[pStoreId]||[]).find(d=>d.id===editDay.dayId);
      if(day){
        const nq=(day.queue||[]).map(p=>p.name===pName?{...p,entryTime:newEntry,exitTime:newExit,breaks:newBreaks}:p);
        await setDoc(histDayRef(pStoreId,editDay.dayId),{...day,queue:nq});
        setAllHist(prev=>({...prev,[pStoreId]:(prev[pStoreId]||[]).map(d=>d.id===editDay.dayId?{...d,queue:nq}:d)}));
      }
    }

    const en=newExit?new Date(newExit):new Date();
    const tM=en-new Date(newEntry);
    const bM=newBreaks.reduce((a,b)=>{const bE=b.end?new Date(b.end):new Date();return a+(bE-new Date(b.start));},0);
    const workedMin=Math.round(Math.max(0,tM-bM)/60000);
    setPResult(prev=>{
      if(!prev)return prev;
      const days=prev.days.map(d=>d.dayId===editDay.dayId?{...d,entryTime:newEntry,exitTime:newExit,breaks:newBreaks,workedMin}:d);
      return{days,daysCount:days.length,totalWorkedMin:days.reduce((a,d)=>a+d.workedMin,0)};
    });
    setEditSaving(false);setEditDay(null);
  };

  const runDash=useCallback(()=>{
    if(!dFrom||!dTo||dStores.length===0){setDData(null);return;}
    setDBusy(true);
    const from=new Date(dFrom+"T00:00:00"),to=new Date(dTo+"T23:59:59");
    const allSvcs=[],staffMap={},reasonMap={},storeMap={},allDemands=[];
    const hC={};for(let h=8;h<=21;h++)hC[h]=0;
    dStores.forEach(sid=>{
      const st=stores.find(s=>s.id===sid);storeMap[sid]={name:st?.name||sid,svc:0,sales:0};
      const hist=allHist[sid]||[];const cur=sessions[sid];const allD=[...hist];
      let curInRange=false;
      if(cur?.startedAt){const sd=new Date(cur.startedAt);if(sd>=from&&sd<=to){allD.push({...cur,id:"current"});curInRange=true;}}
      allD.forEach(day=>{
        const dd=new Date(day.startedAt);if(dd<from||dd>to)return;
        (day.services||[]).forEach(sv=>{
          allSvcs.push(sv);storeMap[sid].svc++;if(sv.isSale)storeMap[sid].sales++;
          const h=new Date(sv.startTime).getHours();if(h>=8&&h<=21)hC[h]=(hC[h]||0)+1;
          if(!sv.isSale){const l=sv.outcomeLabel||"Outro";reasonMap[l]=(reasonMap[l]||0)+1;}
          const key=`${sid}_${sv.salespersonName}`;
          if(!staffMap[key])staffMap[key]={name:sv.salespersonName,store:st?.name||sid,svc:0,sales:0};
          staffMap[key].svc++;if(sv.isSale)staffMap[key].sales++;
        });
        (day.demands||[]).forEach(d=>allDemands.push({...d,_store:st?.name||sid}));
      });
      // Demandas de hoje (ainda não fechadas) contam se a loja abriu dentro do período.
      if(curInRange)(demandsLive[sid]||[]).forEach(d=>allDemands.push({...d,_store:st?.name||sid}));
    });
    const tSvc=allSvcs.length,tSales=allSvcs.filter(s=>s.isSale).length;
    const conv=tSvc>0?Math.round((tSales/tSvc)*100):0;
    const durs=allSvcs.filter(s=>s.startTime&&s.endTime).map(s=>new Date(s.endTime)-new Date(s.startTime));
    const avgDur=durs.length?Math.round(durs.reduce((a,b)=>a+b,0)/durs.length/60000):0;
    const sortedR=Object.entries(reasonMap).sort((a,b)=>b[1]-a[1]);
    const sortedStaff=Object.values(staffMap).map(p=>({...p,conv:p.svc>0?Math.round((p.sales/p.svc)*100):0})).sort((a,b)=>b.sales-a.sales);
    const sortedStores=Object.values(storeMap).map(s=>({...s,conv:s.svc>0?Math.round((s.sales/s.svc)*100):0})).sort((a,b)=>b.sales-a.sales);
    const sortedH=Object.entries(hC).sort((a,b)=>parseInt(a)-parseInt(b));
    const maxH=Math.max(...sortedH.map(([,c])=>c),1);
    const peakH=sortedH.slice().sort((a,b)=>b[1]-a[1])[0];
    // Tarefas com SLA — tempo de resolução (criação → conclusão) e % no prazo.
    const doneTasks=allDemands.filter(d=>d.status==="CONCLUIDA_NO_PRAZO"||d.status==="CONCLUIDA_ATRASADA");
    const resTimes=doneTasks.filter(d=>d.createdAt&&d.completedAt).map(d=>new Date(d.completedAt)-new Date(d.createdAt));
    const avgResolution=resTimes.length?Math.round(resTimes.reduce((a,b)=>a+b,0)/resTimes.length/60000):0;
    const onTimePct=doneTasks.length?Math.round((doneTasks.filter(d=>d.status==="CONCLUIDA_NO_PRAZO").length/doneTasks.length)*100):0;
    const tTasksDone=doneTasks.length,tTasksLate=allDemands.filter(d=>d.status==="ATRASADA"||d.status==="ESCALADA").length;
    // Pontuação da equipe — quem concluiu cada tarefa e quantos pontos ganhou.
    const pointsMap={};
    doneTasks.forEach(d=>{
      if(!d.completedBy)return;
      const key=`${d._store}_${d.completedBy}`;
      if(!pointsMap[key])pointsMap[key]={name:d.completedBy,store:d._store,tasks:0,points:0};
      pointsMap[key].tasks++;pointsMap[key].points+=d.pointsAwarded||0;
    });
    const sortedPoints=Object.values(pointsMap).sort((a,b)=>b.points-a.points);

    // Reservas — mesmo filtro de período/lojas do dashboard, usando createdAt
    // da reserva. "Encerradas elegíveis" = convertida, parcial, perdida ou
    // cancelada — exceto cancelamento por erro/duplicidade, que não é uma
    // oportunidade comercial perdida de verdade (só corrige um cadastro).
    const resInRange=reservations.filter(r=>dStores.includes(r.storeId)&&r.createdAt&&new Date(r.createdAt)>=from&&new Date(r.createdAt)<=to);
    const NON_LOSS_CANCEL=["Cadastro duplicado","Erro de cadastro"];
    const resEligible=resInRange.filter(r=>["CONVERTIDA","PARCIAL","PERDIDA","CANCELADA"].includes(r.status)&&!(r.status==="CANCELADA"&&NON_LOSS_CANCEL.includes(r.cancellationReason)));
    const resConvertedAny=resEligible.filter(r=>r.status==="CONVERTIDA"||r.status==="PARCIAL");
    const resConvertedFull=resEligible.filter(r=>r.status==="CONVERTIDA");
    const resTaxaConversao=resEligible.length>0?Math.round((resConvertedAny.length/resEligible.length)*100):0;
    const resConversaoIntegral=resEligible.length>0?Math.round((resConvertedFull.length/resEligible.length)*100):0;
    const resValorReservado=resEligible.reduce((a,r)=>a+(r.estimatedTotal||0),0);
    const resValorVendido=resEligible.reduce((a,r)=>a+(r.convertedTotal||0),0);
    const resConversaoValor=resValorReservado>0?Math.round((resValorVendido/resValorReservado)*100):0;
    const resLiveNow=resInRange.map(r=>({...r,liveStatus:liveReservationStatus(r,new Date())}));
    const resLossReasonMap={},resCancelReasonMap={};
    resInRange.forEach(r=>{
      if(r.status==="PERDIDA"&&r.cancellationReason)resLossReasonMap[r.cancellationReason]=(resLossReasonMap[r.cancellationReason]||0)+1;
      if(r.status==="CANCELADA"&&r.cancellationReason)resCancelReasonMap[r.cancellationReason]=(resCancelReasonMap[r.cancellationReason]||0)+1;
    });
    const resData={
      total:resInRange.length,
      ativas:resLiveNow.filter(r=>RESERVATION_OPEN_STATUSES.includes(r.liveStatus)).length,
      vencidas:resLiveNow.filter(r=>r.liveStatus==="VENCIDA").length,
      convertidas:resConvertedAny.length,
      eligibleCount:resEligible.length,
      taxaConversao:resTaxaConversao,
      conversaoIntegral:resConversaoIntegral,
      conversaoValor:resConversaoValor,
      valorReservado:resValorReservado,
      valorVendido:resValorVendido,
      retornos:returnOnTimeStats(resInRange,new Date()),
      sortedLossReasons:Object.entries(resLossReasonMap).sort((a,b)=>b[1]-a[1]),
      sortedCancelReasons:Object.entries(resCancelReasonMap).sort((a,b)=>b[1]-a[1]),
    };

    setDData({tSvc,tSales,conv,avgDur,sortedR,sortedStaff,sortedStores,sortedH,maxH,peakH,avgResolution,onTimePct,tTasksDone,tTasksLate,sortedPoints,resData});
    setDBusy(false);
  },[dFrom,dTo,dStores,allHist,sessions,demandsLive,stores,reservations]);

  const mx=sid=>{const d=sessions[sid]||{queue:[],services:[]};const sv=d.services||[],q=d.queue||[];const sa=sv.filter(s=>s.isSale).length;return{svc:sv.length,sales:sa,conv:sv.length>0?Math.round((sa/sv.length)*100):0,active:q.filter(p=>p.status!=="done").length,queue:q,services:sv,startedAt:d.startedAt};};
  const actSt=stores.filter(s=>s.active!==false);
  const allSvc=actSt.reduce((a,s)=>a+(sessions[s.id]?.services||[]).length,0);
  const allSales=actSt.reduce((a,s)=>a+(sessions[s.id]?.services||[]).filter(x=>x.isSale).length,0);
  const allConv=allSvc>0?Math.round((allSales/allSvc)*100):0;

  const [storeMsg,setStoreMsg]=useState("");
  const addStore=async()=>{
    if(!newName.trim()||!newPin.trim())return;
    if(!SECURE){setSaving(true);await setDoc(storeRef(uid()),{name:newName.trim(),pin:newPin.trim(),active:true,createdAt:serverTimestamp()});setNewName("");setNewPin("");setShowAdd(false);setSaving(false);return;}
    // Modo seguro: cria a conta da loja no Firebase Authentication. O PIN não é gravado no banco.
    const pinV=newPin.trim();
    if(!/^\d+$/.test(pinV)||pinV.length<MIN_PIN){setStoreMsg(`O PIN precisa ter ${MIN_PIN} números ou mais.`);return;}
    setSaving(true);setStoreMsg("");
    try{
      const id=uid(), name=newName.trim();
      const authUid=await createStoreAccount(id,pinV);
      await setDoc(userRef(authUid),{role:"store",storeId:id,email:storeEmail(id),createdAt:serverTimestamp()});
      await setDoc(storeRef(id),{name,active:true,createdAt:serverTimestamp()});
      await setDoc(storePublicRef(id),{name,active:true});
      setNewName("");setNewPin("");setShowAdd(false);
      setStoreMsg(`Loja "${name}" criada. PIN: ${pinV} — anote e entregue à gerente; ele não fica salvo no sistema.`);
    }catch(e){setStoreMsg("Não foi possível criar a loja: "+(e?.code||e?.message||"erro"));}
    setSaving(false);
  };
  const saveEdit=async()=>{
    if(!editSt)return;setSaving(true);
    if(SECURE){await setDoc(storeRef(editSt.id),{name:editSt.name},{merge:true});await setDoc(storePublicRef(editSt.id),{name:editSt.name},{merge:true});}
    else await setDoc(storeRef(editSt.id),{name:editSt.name,pin:editSt.pin},{merge:true});
    setEditSt(null);setSaving(false);
  };
  const toggleActive=async s=>{
    await setDoc(storeRef(s.id),{active:!s.active},{merge:true});
    if(SECURE)await setDoc(storePublicRef(s.id),{active:!s.active},{merge:true});
  };

  // Keep the open "Equipe" modal reflecting live Firestore data (roster edits
  // from another tab/device, or our own writes coming back through onSnapshot).
  useEffect(()=>{
    setTeamStore(prev=>{
      if(!prev)return prev;
      return stores.find(s=>s.id===prev.id)||prev;
    });
  },[stores]);

  const addMember=async()=>{
    const name=newMemberName.trim();if(!name||!teamStore)return;
    const roster=teamStore.roster||[];
    if(roster.some(m=>m.name.toLowerCase()===name.toLowerCase()))return; // já cadastrada
    const nr=[...roster,{id:uid(),name,sells:newMemberSells}];
    await setDoc(storeRef(teamStore.id),{roster:nr},{merge:true});
    setNewMemberName("");setNewMemberSells(true);
  };
  const toggleSells=async(id)=>{
    if(!teamStore)return;
    const nr=(teamStore.roster||[]).map(m=>m.id===id?{...m,sells:m.sells===false}:m);
    await setDoc(storeRef(teamStore.id),{roster:nr},{merge:true});
  };
  const removeMember=async(id)=>{
    if(!teamStore)return;
    const nr=(teamStore.roster||[]).filter(m=>m.id!==id);
    await setDoc(storeRef(teamStore.id),{roster:nr},{merge:true});
  };

  const comprasPendentes=logistics.filter(r=>r.status==="COMPRA");
  const TABS=[{id:"overview",label:"Hoje",icon:"chart"},{id:"dashboard",label:"Dashboard",icon:"trend"},{id:"compras",label:"Compras",icon:"tag",badge:comprasPendentes.length},{id:"ponto",label:"Ponto",icon:"clock"},{id:"history",label:"Histórico",icon:"cal"},{id:"stores",label:"Lojas",icon:"store"}];

  if(tab==="detail"&&detailStore){const m=mx(detailStore.id);const dm=demandsLive[detailStore.id]||[];return(<AppShell><Topbar title={detailStore.name} sub={`Dia atual · desde ${fmtTime(m.startedAt)}`} actions={<><Btn variant="ghost" style={{display:"flex",alignItems:"center",gap:5}} onClick={()=>setTab("overview")}><Icon name="back" size={13} color={VI.muted}/>Painel</Btn><Btn variant="ghost" style={{display:"flex",alignItems:"center",gap:5}} onClick={()=>exportPDF(detailStore.name,m.queue,m.services,m.startedAt,dm)}><Icon name="print" size={13} color={VI.muted}/>PDF</Btn></>}/><StatsRow items={[{num:m.svc,label:"Atendimentos"},{num:m.sales,label:"Vendas",color:VI.green},{num:`${m.conv}%`,label:"Conversão"},{num:m.active,label:"Em turno"}]}/><ReportView services={m.services} queue={m.queue} tSvc={m.svc} tSales={m.sales} conv={m.conv} demands={dm}/></AppShell>);}
  if(tab==="histDetail"&&detailRec){const{storeName,record:rec}=detailRec;const sv=rec.services||[],q=rec.queue||[],dm=rec.demands||[];const ts=sv.length,tsa=sv.filter(s=>s.isSale).length,cr=ts>0?Math.round((tsa/ts)*100):0;return(<AppShell><Topbar title={storeName} sub={`${fmtShort(rec.startedAt)} · ${fmtTime(rec.startedAt)} – ${fmtTime(rec.closedAt)}`} actions={<><Btn variant="ghost" style={{display:"flex",alignItems:"center",gap:5}} onClick={()=>setTab("history")}><Icon name="back" size={13} color={VI.muted}/>Histórico</Btn><Btn variant="ghost" style={{display:"flex",alignItems:"center",gap:5}} onClick={()=>exportPDF(storeName,q,sv,rec.startedAt,dm)}><Icon name="print" size={13} color={VI.muted}/>PDF</Btn></>}/><StatsRow items={[{num:ts,label:"Atendimentos"},{num:tsa,label:"Vendas",color:VI.green},{num:`${cr}%`,label:"Conversão"},{num:q.length,label:"Funcionárias"}]}/><ReportView services={sv} queue={q} tSvc={ts} tSales={tsa} conv={cr} demands={dm}/></AppShell>);}

  return(<AppShell>
    <Topbar title="Painel Admin" sub={<span style={{textTransform:"capitalize"}}>{fmtDate(now)}</span>}
      actions={<Btn variant="ghost" style={{padding:"9px 10px",display:"flex",alignItems:"center"}} onClick={onLogout}><Icon name="logout" size={13} color={VI.muted}/></Btn>}/>

    <div style={{display:"flex",gap:6,padding:"10px 22px",borderBottom:`1px solid ${VI.border}`,background:VI.surface,overflowX:"auto"}}>
      {TABS.map(t=>{
        const active=tab===t.id;
        return(<button key={t.id} onClick={()=>setTab(t.id)}
          style={{display:"flex",alignItems:"center",gap:5,padding:"7px 12px",borderRadius:8,flex:1,justifyContent:"center",
                  border:`1px solid ${active?VI.terra:VI.border}`,background:active?`${VI.terra}12`:"transparent",
                  color:active?VI.terra:VI.muted,fontSize:12,fontWeight:active?600:500,
                  cursor:"pointer",fontFamily:"inherit",flexShrink:0,whiteSpace:"nowrap"}}>
          <Icon name={t.icon} size={13} color={active?VI.terra:VI.muted}/>{t.label}
          {t.badge>0&&<span style={{fontSize:10,fontWeight:700,background:VI.terra,color:"#fff",borderRadius:99,padding:"1px 6px",marginLeft:1}}>{t.badge}</span>}
        </button>);
      })}
    </div>

    {tab==="overview"&&<>
      <div style={{display:"grid",gridTemplateColumns:"repeat(4,1fr)",gap:10,margin:"18px 22px 0"}}>
        {[{num:actSt.length,label:"Lojas Ativas"},{num:allSvc,label:"Atendimentos"},{num:allSales,label:"Vendas",color:VI.green},{num:`${allConv}%`,label:"Conversão"}].map((s,i)=>(
          <div key={i} style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,padding:"14px 10px",textAlign:"center"}}>
            <div style={{fontSize:24,fontWeight:700,color:s.color||VI.carvao,letterSpacing:"-0.02em",lineHeight:1}}>{s.num}</div>
            <div style={{fontSize:10,color:VI.muted,textTransform:"uppercase",marginTop:4}}>{s.label}</div>
          </div>
        ))}
      </div>
      <div style={{padding:"22px 22px 0"}}>
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:10}}>
          <span style={{fontSize:11,fontWeight:600,textTransform:"uppercase",letterSpacing:"0.06em",color:VI.muted}}>Lojas</span>
          <span style={{fontSize:11,background:VI.surfaceAlt,color:VI.muted,padding:"2px 8px",borderRadius:99,border:`1px solid ${VI.border}`}}>{stores.length}</span>
        </div>
        {stores.length===0&&<div style={{textAlign:"center",padding:"40px 20px",color:VI.muted}}><Icon name="store" size={32} color={VI.border} sw={1}/><p style={{marginTop:10}}>Nenhuma loja cadastrada.</p><Btn variant="accent" style={{display:"inline-flex",alignItems:"center",gap:5,marginTop:14}} onClick={()=>setTab("stores")}><Icon name="plus" size={13} color="#fff"/>Criar loja</Btn></div>}
        {stores.map(s=>{const m=mx(s.id);const cc=m.conv>=60?VI.green:m.conv>=40?VI.yellow:VI.red;const barColor=s.active===false?VI.border:m.active>0?VI.green:VI.gold;return(
          <div key={s.id} onClick={()=>{setDetailStore(s);setTab("detail");}}
            style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,marginBottom:7,cursor:"pointer",opacity:s.active===false?.5:1,transition:"border-color .2s",display:"flex",overflow:"hidden"}}
            onMouseEnter={e=>e.currentTarget.style.borderColor=VI.terra}
            onMouseLeave={e=>e.currentTarget.style.borderColor=VI.border}>
            <div style={{width:3,flexShrink:0,background:barColor}}/>
            <div style={{flex:1,padding:"13px 16px",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
              <div>
                <div style={{fontWeight:600,fontSize:14,color:VI.carvao}}>{s.name}</div>
                {s.active===false?<div style={{fontSize:11,color:VI.muted,marginTop:2}}>Inativa</div>
                  :m.active>0?<div style={{fontSize:11,color:VI.muted,marginTop:2,display:"flex",alignItems:"center",gap:4}}><span style={{width:5,height:5,borderRadius:"50%",background:VI.green,display:"inline-block"}}/>{m.active} em turno · desde {fmtTime(m.startedAt)}</div>
                  :<div style={{fontSize:11,color:VI.muted,marginTop:2}}>Sem atividade</div>}
              </div>
              <div style={{display:"flex",alignItems:"center",gap:10}}>
                {m.svc>0&&<div style={{display:"flex",gap:14}}>{[{v:m.svc,l:"Atend."},{v:m.sales,l:"Vendas",c:VI.green},{v:`${m.conv}%`,l:"Conv.",c:cc}].map(({v,l,c})=><div key={l} style={{textAlign:"center"}}><div style={{fontSize:18,fontWeight:700,color:c||VI.carvao,letterSpacing:"-0.02em"}}>{v}</div><div style={{fontSize:10,color:VI.muted,textTransform:"uppercase"}}>{l}</div></div>)}</div>}
                <Icon name="chevR" size={15} color={VI.border}/>
              </div>
            </div>
          </div>
        );})}
      </div>
    </>}

    {tab==="compras"&&(()=>{
      // Agrupa primeiro por fornecedor (visão principal do Admin: fechar um pedido
      // consolidado por fornecedor) e, dentro de cada um, por referência — a mesma
      // peça pode ter sido pedida por mais de uma loja. O Admin pode comprar tudo
      // de um fornecedor de uma vez, comprar só uma referência, ou não fazer nada
      // e deixar acumular até juntar um pedido maior.
      const supplierMap={};
      comprasPendentes.forEach(r=>{
        const sKey=r.fornecedor||"Sem fornecedor";
        if(!supplierMap[sKey])supplierMap[sKey]={fornecedor:sKey,items:[],refs:{}};
        supplierMap[sKey].items.push(r);
        const rKey=r.reference;
        if(!supplierMap[sKey].refs[rKey])supplierMap[sKey].refs[rKey]={reference:rKey,items:[]};
        supplierMap[sKey].refs[rKey].items.push(r);
      });
      const allSuppliers=Object.values(supplierMap)
        .map(s=>({...s,refList:Object.values(s.refs).sort((a,b)=>b.items.length-a.items.length)}))
        .sort((a,b)=>b.items.length-a.items.length);
      const fornecedorNames=allSuppliers.map(s=>s.fornecedor).sort((a,b)=>a.localeCompare(b,"pt-BR"));
      const suppliersShown=fornecedorFilter?allSuppliers.filter(s=>s.fornecedor===fornecedorFilter):allSuppliers;
      const totalReferencias=new Set(comprasPendentes.map(r=>r.reference)).size;
      const resolved=logistics.filter(r=>r.status==="RESOLVIDO"||r.status==="CANCELADO").sort((a,b)=>new Date(b.resolvedAt)-new Date(a.resolvedAt));

      const markBought=async(ids)=>{
        if(!buyerName.trim())return;
        for(const id of ids)await resolveLogistics(id,{handledBy:buyerName.trim()});
      };
      const startEditFornecedor=(key,current)=>{setEditingFornecedor(key);setEditFornecedorValue(current||"");};
      const saveFornecedor=async(ids)=>{
        if(!editFornecedorValue.trim()||!buyerName.trim())return;
        for(const id of ids)await updateLogisticsFornecedor(id,{fornecedor:editFornecedorValue.trim(),handledBy:buyerName.trim()});
        setEditingFornecedor(null);
      };

      return(<div style={{padding:"18px 22px"}}>
        <div style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,padding:18,marginBottom:14}}>
          <div style={{fontSize:11,fontWeight:600,textTransform:"uppercase",letterSpacing:"0.06em",color:VI.muted,marginBottom:10}}>Compras por fornecedor</div>
          <div style={{display:"grid",gridTemplateColumns:"repeat(3,1fr)",gap:10,marginBottom:14}}>
            {[{n:allSuppliers.length,l:"Fornecedores"},{n:totalReferencias,l:"Referências"},{n:comprasPendentes.length,l:"Pedidos em aberto"}].map((k,i)=>(
              <div key={i} style={{textAlign:"center"}}>
                <div style={{fontSize:22,fontWeight:700,color:VI.carvao,letterSpacing:"-0.02em",lineHeight:1}}>{k.n}</div>
                <div style={{fontSize:10,color:VI.muted,textTransform:"uppercase",marginTop:4}}>{k.l}</div>
              </div>
            ))}
          </div>
          <div style={{fontSize:11,color:VI.muted,marginBottom:5,textTransform:"uppercase",letterSpacing:"0.05em"}}>Seu nome (para marcar como comprado)</div>
          <Inp value={buyerName} onChange={e=>setBuyerName(e.target.value)} placeholder="Quem está comprando" style={{marginBottom:0}}/>
        </div>

        {fornecedorNames.length>1&&<div style={{display:"flex",flexWrap:"wrap",gap:7,marginBottom:14}}>
          <button onClick={()=>setFornecedorFilter("")} style={{background:!fornecedorFilter?`${VI.terra}18`:"transparent",border:`1px solid ${!fornecedorFilter?VI.terra:VI.border}`,borderRadius:20,padding:"5px 12px",color:!fornecedorFilter?VI.terra:VI.muted,fontSize:12,cursor:"pointer",fontFamily:"inherit",fontWeight:!fornecedorFilter?600:400}}>Todos os fornecedores</button>
          {fornecedorNames.map(f=>(
            <button key={f} onClick={()=>setFornecedorFilter(f)} style={{background:fornecedorFilter===f?`${VI.terra}18`:"transparent",border:`1px solid ${fornecedorFilter===f?VI.terra:VI.border}`,borderRadius:20,padding:"5px 12px",color:fornecedorFilter===f?VI.terra:VI.muted,fontSize:12,cursor:"pointer",fontFamily:"inherit",fontWeight:fornecedorFilter===f?600:400}}>{f}</button>
          ))}
        </div>}

        {suppliersShown.length===0&&<div style={{textAlign:"center",padding:"40px 20px",color:VI.muted}}><Icon name="tag" size={32} color={VI.border} sw={1}/><p style={{marginTop:10}}>{fornecedorFilter?"Nenhum pedido deste fornecedor.":"Nenhuma referência pendente de compra."}</p></div>}

        {suppliersShown.map(s=>{const supplierIds=s.items.map(it=>it.id);return(
          <div key={s.fornecedor} style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,padding:"14px 16px",marginBottom:12}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:10,paddingBottom:10,borderBottom:`1px solid ${VI.border}`}}>
              <div style={{minWidth:0}}>
                <div style={{fontWeight:700,fontSize:15,color:VI.carvao}}>{s.fornecedor}</div>
                <div style={{fontSize:11,color:VI.muted,marginTop:2}}>{s.refList.length} referência{s.refList.length!==1?"s":""} · {s.items.length} pedido{s.items.length!==1?"s":""}</div>
              </div>
              <Btn variant="success" style={{display:"flex",alignItems:"center",gap:6,flexShrink:0}} disabled={!buyerName.trim()} onClick={()=>markBought(supplierIds)}>
                <Icon name="check" size={13} color="#fff"/>Comprar tudo
              </Btn>
            </div>

            {s.refList.map(g=>{const gKey=`${g.reference}__${s.fornecedor}`;const ids=g.items.map(it=>it.id);return(
              <div key={gKey} style={{borderTop:`1px solid ${VI.border}`,paddingTop:10,marginTop:10}}>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",gap:10,marginBottom:6}}>
                  <div style={{flex:1,minWidth:0}}>
                    <div style={{fontWeight:600,fontSize:14,color:VI.carvao}}>{g.reference}</div>
                    {editingFornecedor===gKey&&<div style={{display:"flex",gap:6,marginTop:6}}>
                      <select autoFocus value={editFornecedorValue} onChange={e=>setEditFornecedorValue(e.target.value)}
                        style={{flex:1,background:VI.cream,border:`1px solid ${VI.border}`,borderRadius:7,padding:"8px 10px",fontSize:13,fontFamily:"inherit",cursor:"pointer",color:editFornecedorValue?VI.carvao:VI.muted}}>
                        <option value="">Selecione o fornecedor</option>
                        {FORNECEDORES.map(f=><option key={f} value={f}>{f}</option>)}
                      </select>
                      <Btn variant="accent" style={{flexShrink:0}} disabled={!editFornecedorValue.trim()||!buyerName.trim()} onClick={()=>saveFornecedor(ids)}>Salvar</Btn>
                      <Btn variant="ghost" style={{flexShrink:0}} onClick={()=>setEditingFornecedor(null)}>Cancelar</Btn>
                    </div>}
                  </div>
                  <div style={{display:"flex",alignItems:"center",gap:6,flexShrink:0}}>
                    <span style={{fontSize:11,fontWeight:700,padding:"3px 9px",borderRadius:5,background:VI.surfaceAlt,color:VI.muted,whiteSpace:"nowrap"}}>{g.items.length} pedido{g.items.length!==1?"s":""}</span>
                    {editingFornecedor!==gKey&&<button onClick={()=>startEditFornecedor(gKey,s.fornecedor)} style={{background:"none",border:"none",cursor:"pointer",padding:2,display:"flex"}} title="Trocar fornecedor desta referência"><Icon name="edit" size={11} color={VI.muted}/></button>}
                  </div>
                </div>
                {g.items.map(it=>(
                  <div key={it.id} style={{fontSize:12,color:VI.muted,marginBottom:2}}>
                    {it.storeName} · {it.sellerName}{it.desired?` · pretendido: ${it.desired}`:""} · {fmtShort(it.createdAt)}
                  </div>
                ))}
                <Btn variant="ghost" style={{width:"100%",marginTop:8,display:"flex",alignItems:"center",justifyContent:"center",gap:6}}
                  disabled={!buyerName.trim()} onClick={()=>markBought(ids)}>
                  <Icon name="check" size={13} color={VI.terra}/>Marcar esta referência como comprada
                </Btn>
              </div>
            );})}
          </div>
        );})}

        {resolved.length>0&&<div style={{marginTop:18}}>
          <button onClick={()=>setShowResolvedCompras(v=>!v)} style={{display:"flex",alignItems:"center",gap:6,background:"none",border:"none",color:VI.terra,fontSize:12,fontWeight:600,cursor:"pointer",fontFamily:"inherit",padding:0}}>
            <Icon name={showResolvedCompras?"chevD":"chevR"} size={12} color={VI.terra}/>Histórico ({resolved.length})
          </button>
          {showResolvedCompras&&<div style={{marginTop:10}}>
            {resolved.map(r=>(
              <div key={r.id} style={{background:VI.surfaceAlt,border:`1px solid ${VI.border}`,borderRadius:8,padding:"10px 13px",marginBottom:5}}>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                  <span style={{fontSize:13,fontWeight:500,color:VI.carvao}}>{r.reference}</span>
                  <LogBadge status={r.status}/>
                </div>
                <div style={{fontSize:11,color:VI.muted,marginTop:3}}>{r.storeName} · {r.fornecedor?`fornecedor: ${r.fornecedor}`:""} · tratado por {r.handledBy||"—"}</div>
              </div>
            ))}
          </div>}
        </div>}
      </div>);
    })()}

    {tab==="history"&&<div style={{padding:"18px 22px"}}>
      <div style={{fontSize:11,fontWeight:600,textTransform:"uppercase",letterSpacing:"0.06em",color:VI.muted,marginBottom:12}}>Dias encerrados</div>
      {stores.every(s=>(histories[s.id]||[]).length===0)&&<div style={{textAlign:"center",padding:"40px",color:VI.muted}}><Icon name="cal" size={32} color={VI.border} sw={1}/><p style={{marginTop:10}}>Nenhum dia encerrado ainda.</p></div>}
      {stores.map(s=>{const hist=histories[s.id]||[];if(hist.length===0)return null;const open=histStore===s.id;return(
        <div key={s.id} style={{marginBottom:10}}>
          <button onClick={()=>setHistStore(open?null:s.id)} style={{display:"flex",justifyContent:"space-between",alignItems:"center",width:"100%",background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:10,padding:"12px 14px",cursor:"pointer",fontFamily:"inherit",color:VI.carvao}}>
            <span style={{fontWeight:600,fontSize:14}}>{s.name}</span>
            <div style={{display:"flex",alignItems:"center",gap:7}}><span style={{fontSize:12,color:VI.muted}}>{hist.length} dia{hist.length!==1?"s":""}</span><Icon name={open?"chevD":"chevR"} size={13} color={VI.muted}/></div>
          </button>
          {open&&<div style={{marginTop:4}}>{hist.map(rec=>{const sv=rec.services||[],sa=sv.filter(s=>s.isSale).length,cr=sv.length>0?Math.round((sa/sv.length)*100):0,cc=cr>=60?VI.green:cr>=40?VI.yellow:VI.red;return(
            <div key={rec.id} onClick={()=>{setDetailRec({storeName:s.name,record:rec});setTab("histDetail");}}
              style={{background:VI.surfaceAlt,border:`1px solid ${VI.border}`,borderRadius:8,padding:"10px 13px",marginBottom:5,cursor:"pointer",display:"flex",justifyContent:"space-between",alignItems:"center",transition:"border-color .2s"}}
              onMouseEnter={e=>e.currentTarget.style.borderColor=VI.terra}
              onMouseLeave={e=>e.currentTarget.style.borderColor=VI.border}>
              <div><div style={{fontWeight:500,fontSize:13,color:VI.carvao}}>{fmtShort(rec.startedAt)}</div><div style={{fontSize:11,color:VI.muted,marginTop:1}}>{fmtTime(rec.startedAt)} – {fmtTime(rec.closedAt)}</div></div>
              <div style={{display:"flex",gap:12}}>{[{v:sv.length,l:"Atend."},{v:sa,l:"Vendas",c:VI.green},{v:`${cr}%`,l:"Conv.",c:cc}].map(({v,l,c})=><div key={l} style={{textAlign:"center"}}><div style={{fontSize:16,fontWeight:700,color:c||VI.carvao}}>{v}</div><div style={{fontSize:10,color:VI.muted,textTransform:"uppercase"}}>{l}</div></div>)}</div>
            </div>);})}</div>}
        </div>
      );})}
    </div>}

    {tab==="dashboard"&&<div style={{padding:"18px 22px"}}>
      <div style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,padding:18,marginBottom:12}}>
        <div style={{fontSize:11,fontWeight:600,textTransform:"uppercase",letterSpacing:"0.06em",color:VI.muted,marginBottom:12}}>Filtros</div>
        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:12}}>
          {[["Data inicial",dFrom,setDFrom],["Data final",dTo,setDTo]].map(([l,v,s])=>(
            <div key={l}><div style={{fontSize:11,color:VI.muted,marginBottom:5,textTransform:"uppercase",letterSpacing:"0.05em"}}>{l}</div>
            <input type="date" value={v} onChange={e=>s(e.target.value)} style={{width:"100%",background:VI.cream,border:`1px solid ${VI.border}`,borderRadius:7,padding:"10px 12px",color:VI.carvao,fontSize:13,fontFamily:"inherit",outline:"none",boxSizing:"border-box"}}/></div>
          ))}
        </div>
        <div style={{fontSize:11,color:VI.muted,marginBottom:7,textTransform:"uppercase",letterSpacing:"0.05em"}}>Lojas</div>
        <div style={{display:"flex",flexWrap:"wrap",gap:7,marginBottom:14}}>
          <button onClick={()=>setDStores(dStores.length===stores.length?[]:stores.map(s=>s.id))} style={{background:dStores.length===stores.length?`${VI.terra}18`:"transparent",border:`1px solid ${dStores.length===stores.length?VI.terra:VI.border}`,borderRadius:20,padding:"5px 12px",color:dStores.length===stores.length?VI.terra:VI.muted,fontSize:12,cursor:"pointer",fontFamily:"inherit",fontWeight:600}}>
            {dStores.length===stores.length?"Todas selecionadas":"Todas"}
          </button>
          {stores.map(s=>{const sel=dStores.includes(s.id);return(<button key={s.id} onClick={()=>setDStores(sel?dStores.filter(id=>id!==s.id):[...dStores,s.id])} style={{background:sel?`${VI.terra}18`:"transparent",border:`1px solid ${sel?VI.terra:VI.border}`,borderRadius:20,padding:"5px 12px",color:sel?VI.terra:VI.muted,fontSize:12,cursor:"pointer",fontFamily:"inherit"}}>{s.name}</button>);})}
        </div>
        <Btn variant="accent" style={{width:"100%",display:"flex",alignItems:"center",justifyContent:"center",gap:7}} disabled={!dFrom||!dTo||dStores.length===0||dBusy} onClick={runDash}>
          <Icon name="trend" size={13} color="#fff"/>{dBusy?"Calculando…":"Gerar dashboard"}
        </Btn>
      </div>

      {dData&&<>
        <div style={{display:"grid",gridTemplateColumns:"repeat(4,1fr)",gap:10,marginBottom:12}}>
          {[{n:dData.tSvc,l:"Atendimentos",c:VI.carvao},{n:dData.tSales,l:"Vendas",c:VI.green},{n:`${dData.conv}%`,l:"Conversão",c:dData.conv>=60?VI.green:dData.conv>=40?VI.yellow:VI.red},{n:dData.avgDur>0?`${dData.avgDur}'`:"—",l:"Tempo Médio",c:VI.carvao}].map((k,i)=>(
            <div key={i} style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,padding:"14px 10px",textAlign:"center"}}>
              <div style={{fontSize:22,fontWeight:700,color:k.c,letterSpacing:"-0.03em",lineHeight:1}}>{k.n}</div>
              <div style={{fontSize:10,color:VI.muted,textTransform:"uppercase",marginTop:4}}>{k.l}</div>
            </div>
          ))}
        </div>
        <div style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,padding:18,marginBottom:10}}>
          <div style={{fontSize:10,color:VI.muted,textTransform:"uppercase",letterSpacing:"0.06em",fontWeight:600,marginBottom:12}}>Tarefas (SLA)</div>
          <div style={{display:"grid",gridTemplateColumns:"repeat(3,1fr)",gap:10}}>
            {[{n:dData.tTasksDone,l:"Concluídas",c:VI.carvao},{n:dData.avgResolution>0?`${dData.avgResolution}'`:"—",l:"Tempo de resolução",c:VI.carvao},{n:dData.tTasksDone>0?`${dData.onTimePct}%`:"—",l:"No prazo",c:dData.onTimePct>=80?VI.green:dData.onTimePct>=50?VI.yellow:VI.red}].map((k,i)=>(
              <div key={i} style={{textAlign:"center"}}>
                <div style={{fontSize:20,fontWeight:700,color:k.c,letterSpacing:"-0.02em",lineHeight:1}}>{k.n}</div>
                <div style={{fontSize:10,color:VI.muted,textTransform:"uppercase",marginTop:4}}>{k.l}</div>
              </div>
            ))}
          </div>
          {dData.tTasksLate>0&&<div style={{marginTop:12,fontSize:12,color:VI.red,display:"flex",alignItems:"center",gap:5}}><Icon name="clock" size={13} color={VI.red}/>{dData.tTasksLate} tarefa{dData.tTasksLate>1?"s":""} atrasada{dData.tTasksLate>1?"s":""} ou escalada{dData.tTasksLate>1?"s":""} no período (ainda em aberto).</div>}
        </div>

        <div style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,padding:18,marginBottom:10}}>
          <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:12}}>
            <div style={{fontSize:10,color:VI.muted,textTransform:"uppercase",letterSpacing:"0.06em",fontWeight:600}}>Reservas</div>
            <div style={{fontSize:11,color:VI.muted}}>{dData.resData.total} criada{dData.resData.total!==1?"s":""} no período</div>
          </div>
          <div style={{display:"grid",gridTemplateColumns:"repeat(2,1fr)",gap:10,marginBottom:14}}>
            {[
              {n:`${dData.resData.taxaConversao}%`,l:"Taxa de conversão",c:dData.resData.taxaConversao>=50?VI.green:dData.resData.taxaConversao>=25?VI.yellow:VI.red},
              {n:`${dData.resData.conversaoIntegral}%`,l:"Conversão integral",c:VI.carvao},
              {n:`${dData.resData.conversaoValor}%`,l:"Conversão por valor",c:VI.carvao},
              {n:dData.resData.retornos.base>0?`${dData.resData.retornos.pct}%`:"—",l:`Retornos no prazo${dData.resData.retornos.base>0?` (${dData.resData.retornos.onTime}/${dData.resData.retornos.base})`:""}`,c:dData.resData.retornos.pct>=70?VI.green:dData.resData.retornos.pct>=40?VI.yellow:VI.red},
            ].map((k,i)=>(
              <div key={i} style={{textAlign:"center"}}>
                <div style={{fontSize:20,fontWeight:700,color:k.c,letterSpacing:"-0.02em",lineHeight:1}}>{k.n}</div>
                <div style={{fontSize:10,color:VI.muted,textTransform:"uppercase",marginTop:4}}>{k.l}</div>
              </div>
            ))}
          </div>
          <div style={{display:"grid",gridTemplateColumns:"repeat(4,1fr)",gap:10,paddingTop:12,borderTop:`1px solid ${VI.border}`,marginBottom:dData.resData.eligibleCount>0?12:0}}>
            {[
              {n:dData.resData.ativas,l:"Ativas agora"},
              {n:dData.resData.vencidas,l:"Vencidas agora",c:dData.resData.vencidas>0?VI.red:VI.carvao},
              {n:dData.resData.convertidas,l:"Vendas recuperadas",c:VI.green},
              {n:`R$ ${dData.resData.valorVendido.toFixed(0)}`,l:"Valor vendido",c:VI.green},
            ].map((k,i)=>(
              <div key={i} style={{textAlign:"center"}}>
                <div style={{fontSize:16,fontWeight:700,color:k.c||VI.carvao,letterSpacing:"-0.02em",lineHeight:1}}>{k.n}</div>
                <div style={{fontSize:9,color:VI.muted,textTransform:"uppercase",marginTop:4}}>{k.l}</div>
              </div>
            ))}
          </div>
          {dData.resData.eligibleCount===0&&<div style={{fontSize:12,color:VI.muted}}>Nenhuma reserva encerrada (convertida, perdida ou cancelada) no período para calcular conversão.</div>}
          {dData.resData.sortedLossReasons.length>0&&<div style={{marginTop:4}}>
            <div style={{fontSize:11,fontWeight:600,color:VI.muted,marginBottom:8}}>Motivos — cliente retornou sem comprar</div>
            {(()=>{const maxL=dData.resData.sortedLossReasons[0]?.[1]||1;return dData.resData.sortedLossReasons.map(([label,cnt])=>(
              <div key={label} style={{marginBottom:8}}>
                <div style={{display:"flex",justifyContent:"space-between",fontSize:12,marginBottom:3}}><span style={{color:VI.carvao}}>{label}</span><span style={{color:VI.muted}}>{cnt}</span></div>
                <div style={{height:4,background:VI.surfaceAlt,borderRadius:99,overflow:"hidden"}}><div style={{height:"100%",width:`${Math.round((cnt/maxL)*100)}%`,background:VI.red,borderRadius:99}}/></div>
              </div>
            ));})()}
          </div>}
          {dData.resData.sortedCancelReasons.length>0&&<div style={{marginTop:10}}>
            <div style={{fontSize:11,fontWeight:600,color:VI.muted,marginBottom:8}}>Motivos — cancelamentos</div>
            {(()=>{const maxC=dData.resData.sortedCancelReasons[0]?.[1]||1;return dData.resData.sortedCancelReasons.map(([label,cnt])=>(
              <div key={label} style={{marginBottom:8}}>
                <div style={{display:"flex",justifyContent:"space-between",fontSize:12,marginBottom:3}}><span style={{color:VI.carvao}}>{label}</span><span style={{color:VI.muted}}>{cnt}</span></div>
                <div style={{height:4,background:VI.surfaceAlt,borderRadius:99,overflow:"hidden"}}><div style={{height:"100%",width:`${Math.round((cnt/maxC)*100)}%`,background:VI.muted,borderRadius:99}}/></div>
              </div>
            ));})()}
          </div>}
        </div>

        {dData.sortedPoints.length>0&&<div style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,padding:18,marginBottom:10}}>
          <div style={{fontSize:10,color:VI.muted,textTransform:"uppercase",letterSpacing:"0.06em",fontWeight:600,marginBottom:12}}>Pontuação da equipe (tarefas)</div>
          {dData.sortedPoints.map((p,i)=>(
            <div key={`${p.store}_${p.name}`} style={{display:"flex",alignItems:"center",gap:10,borderBottom:`1px solid ${VI.border}`,paddingBottom:8,marginBottom:8}}>
              <div style={{width:26,height:26,background:VI.surfaceAlt,borderRadius:5,flexShrink:0,display:"flex",alignItems:"center",justifyContent:"center",fontSize:10,fontWeight:600,color:VI.muted}}>
                {i===0?<Icon name="star" size={11} color={VI.gold} sw={2}/>:i+1}
              </div>
              <div style={{flex:1,minWidth:0}}><div style={{fontSize:13,fontWeight:500,color:VI.carvao}}>{p.name}</div>{dData.sortedStores.length>1&&<div style={{fontSize:11,color:VI.muted}}>{p.store}</div>}</div>
              <div style={{display:"flex",gap:8,flexShrink:0,fontSize:12,alignItems:"center"}}>
                <span style={{color:VI.muted}}>{p.tasks} tarefa{p.tasks!==1?"s":""}</span>
                <span style={{color:VI.terra,fontWeight:700,minWidth:44,textAlign:"right"}}>{p.points} pts</span>
              </div>
            </div>
          ))}
        </div>}
        {dData.sortedStores.length>1&&<div style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,padding:18,marginBottom:10}}>
          <div style={{fontSize:10,color:VI.muted,textTransform:"uppercase",letterSpacing:"0.06em",fontWeight:600,marginBottom:12}}>Por loja</div>
          {dData.sortedStores.map((s,i)=>{const maxS=dData.sortedStores[0].sales||1;const cc=s.conv>=60?VI.green:s.conv>=40?VI.yellow:VI.red;return(
            <div key={s.name} style={{marginBottom:12}}>
              <div style={{display:"flex",justifyContent:"space-between",marginBottom:4}}><span style={{fontSize:13,fontWeight:500,color:VI.carvao}}>{i+1}. {s.name}</span><div style={{display:"flex",gap:10,fontSize:12}}><span style={{color:VI.muted}}>{s.svc}</span><span style={{color:VI.green,fontWeight:600}}>{s.sales} vendas</span><span style={{color:cc,fontWeight:600}}>{s.conv}%</span></div></div>
              <div style={{height:4,background:VI.surfaceAlt,borderRadius:99,overflow:"hidden"}}><div style={{height:"100%",width:`${Math.round((s.sales/maxS)*100)}%`,background:VI.terra,borderRadius:99}}/></div>
            </div>
          );})}
        </div>}
        <div style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,padding:18,marginBottom:10}}>
          <div style={{fontSize:10,color:VI.muted,textTransform:"uppercase",letterSpacing:"0.06em",fontWeight:600,marginBottom:12}}>Movimento por hora</div>
          <div style={{display:"flex",alignItems:"flex-end",gap:4,height:68,marginBottom:5}}>
            {dData.sortedH.map(([h,c])=>{const ip=h===dData.peakH?.[0]&&c>0;const bh=dData.maxH>0?Math.max((c/dData.maxH)*56,c>0?3:0):0;return(
              <div key={h} style={{flex:1,display:"flex",flexDirection:"column",alignItems:"center",gap:2}}>
                <div style={{fontSize:9,color:VI.muted,opacity:c>0?1:0,fontWeight:700}}>{c>0?c:""}</div>
                <div style={{width:"100%",borderRadius:"2px 2px 0 0",height:bh,background:ip?VI.terra:c>0?VI.blush:VI.border,minHeight:c>0?3:0}}/>
                <div style={{fontSize:9,color:ip?VI.terra:VI.muted}}>{h}h</div>
              </div>
            );})}
          </div>
        </div>
        {dData.sortedR.length>0&&<div style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,padding:18,marginBottom:10}}>
          <div style={{fontSize:10,color:VI.muted,textTransform:"uppercase",letterSpacing:"0.06em",fontWeight:600,marginBottom:12}}>Motivos de não venda</div>
          {(()=>{const total=dData.sortedR.reduce((a,[,c])=>a+c,0);const maxR=dData.sortedR[0]?.[1]||1;return dData.sortedR.map(([label,cnt])=>(
            <div key={label} style={{marginBottom:11}}>
              <div style={{display:"flex",justifyContent:"space-between",fontSize:12,marginBottom:4}}><span style={{color:VI.carvao}}>{label}</span><span style={{color:VI.muted}}>{cnt} ({Math.round((cnt/total)*100)}%)</span></div>
              <div style={{height:4,background:VI.surfaceAlt,borderRadius:99,overflow:"hidden"}}><div style={{height:"100%",width:`${Math.round((cnt/maxR)*100)}%`,background:VI.terra,borderRadius:99}}/></div>
            </div>
          ));})()}
        </div>}
        {dData.sortedStaff.length>0&&<div style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,padding:18,marginBottom:10}}>
          <div style={{fontSize:10,color:VI.muted,textTransform:"uppercase",letterSpacing:"0.06em",fontWeight:600,marginBottom:12}}>Performance por vendedora</div>
          {dData.sortedStaff.map((p,i)=>{const cc=p.conv>=60?VI.green:p.conv>=40?VI.yellow:VI.red;return(
            <div key={p.name} style={{display:"flex",alignItems:"center",gap:10,borderBottom:`1px solid ${VI.border}`,paddingBottom:8,marginBottom:8}}>
              <div style={{width:26,height:26,background:VI.surfaceAlt,borderRadius:5,flexShrink:0,display:"flex",alignItems:"center",justifyContent:"center",fontSize:10,fontWeight:600,color:VI.muted}}>
                {i===0?<Icon name="star" size={11} color={VI.gold} sw={2}/>:i+1}
              </div>
              <div style={{flex:1,minWidth:0}}><div style={{fontSize:13,fontWeight:500,color:VI.carvao}}>{p.name}</div>{dData.sortedStores.length>1&&<div style={{fontSize:11,color:VI.muted}}>{p.store}</div>}</div>
              <div style={{display:"flex",gap:8,flexShrink:0,fontSize:12}}>
                <span style={{color:VI.muted}}>{p.svc} atend.</span>
                <span style={{color:VI.green,fontWeight:600}}>{p.sales} vendas</span>
                <span style={{color:cc,fontWeight:600,minWidth:32,textAlign:"right"}}>{p.conv}%</span>
              </div>
            </div>
          );})}
        </div>}
      </>}
    </div>}

    {tab==="ponto"&&<div style={{padding:"18px 22px"}}>
      <div style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,padding:18,marginBottom:12}}>
        <div style={{fontSize:11,fontWeight:600,textTransform:"uppercase",letterSpacing:"0.06em",color:VI.muted,marginBottom:12}}>Consultar ponto</div>
        <div style={{marginBottom:12}}>
          <div style={{fontSize:11,color:VI.muted,marginBottom:5,textTransform:"uppercase",letterSpacing:"0.05em"}}>Loja</div>
          <select value={pStoreId} onChange={e=>{setPStoreId(e.target.value);setPName("");setPResult(null);}}
            style={{display:"block",width:"100%",background:VI.cream,border:`1px solid ${VI.border}`,borderRadius:7,padding:"10px 12px",fontSize:13,fontFamily:"inherit",cursor:"pointer",color:pStoreId?VI.carvao:VI.muted,outline:"none",boxSizing:"border-box"}}>
            <option value="">Selecione a loja</option>
            {stores.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </div>
        <div style={{marginBottom:12}}>
          <div style={{fontSize:11,color:VI.muted,marginBottom:5,textTransform:"uppercase",letterSpacing:"0.05em"}}>Vendedora</div>
          <select value={pName} onChange={e=>setPName(e.target.value)} disabled={!pStoreId}
            style={{display:"block",width:"100%",background:VI.cream,border:`1px solid ${VI.border}`,borderRadius:7,padding:"10px 12px",fontSize:13,fontFamily:"inherit",cursor:pStoreId?"pointer":"not-allowed",color:pName?VI.carvao:VI.muted,outline:"none",boxSizing:"border-box"}}>
            <option value="">Selecione a vendedora</option>
            {pRoster.map(m=><option key={m.id} value={m.name}>{m.name}</option>)}
          </select>
          {pStoreId&&pRoster.length===0&&<p style={{color:VI.muted,fontSize:12,marginTop:6}}>Esta loja ainda não tem equipe cadastrada.</p>}
        </div>
        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:14}}>
          {[["Data inicial",pFrom,setPFrom],["Data final",pTo,setPTo]].map(([l,v,s])=>(
            <div key={l}><div style={{fontSize:11,color:VI.muted,marginBottom:5,textTransform:"uppercase",letterSpacing:"0.05em"}}>{l}</div>
            <input type="date" value={v} onChange={e=>s(e.target.value)} style={{width:"100%",background:VI.cream,border:`1px solid ${VI.border}`,borderRadius:7,padding:"10px 12px",color:VI.carvao,fontSize:13,fontFamily:"inherit",outline:"none",boxSizing:"border-box"}}/></div>
          ))}
        </div>
        <Btn variant="accent" style={{width:"100%",display:"flex",alignItems:"center",justifyContent:"center",gap:7}} disabled={!pStoreId||!pName||!pFrom||!pTo||pBusy} onClick={runPonto}>
          <Icon name="clock" size={13} color="#fff"/>{pBusy?"Buscando…":"Buscar ponto"}
        </Btn>
        <Btn variant="ghost" style={{width:"100%",display:"flex",alignItems:"center",justifyContent:"center",gap:7,marginTop:8}} disabled={!pFrom||!pTo||pZipBusy} onClick={runPontoZip}>
          <Icon name="print" size={13} color={VI.muted}/>{pZipBusy?"Gerando…":"Exportar todas as vendedoras (1 PDF cada)"}
        </Btn>
        <div style={{fontSize:11,color:VI.muted,marginTop:6}}>Usa o período selecionado acima, todas as lojas. Baixa um ZIP com um PDF por vendedora (escala de entrada, pausas e saída por dia).{pZipMsg?` ${pZipMsg}`:""}</div>
      </div>

      {pResult&&<div style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,padding:18}}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:14,gap:10,flexWrap:"wrap"}}>
          <div>
            <div style={{fontSize:14,fontWeight:600,color:VI.carvao}}>{pName}</div>
            <div style={{display:"flex",gap:16,fontSize:12,marginTop:2}}>
              <span style={{color:VI.muted}}>{pResult.daysCount} dia{pResult.daysCount!==1?"s":""}</span>
              <span style={{color:VI.terra,fontWeight:700}}>{Math.floor(pResult.totalWorkedMin/60)}h {pResult.totalWorkedMin%60}m total</span>
            </div>
          </div>
          <Btn variant="ghost" style={{display:"flex",alignItems:"center",gap:5}} onClick={()=>exportPontoPDF(stores.find(s=>s.id===pStoreId)?.name||"",pName,new Date(pFrom+"T00:00:00"),new Date(pTo+"T23:59:59"),pResult.days,pResult.totalWorkedMin)}>
            <Icon name="print" size={13} color={VI.muted}/>Exportar folha de ponto
          </Btn>
        </div>
        {pResult.days.length===0&&<p style={{color:VI.muted,fontSize:13,textAlign:"center",padding:"20px 0"}}>Nenhum registro de ponto no período.</p>}
        {pResult.days.map((d,i)=>{
          const wh=Math.floor(d.workedMin/60),wm=d.workedMin%60;
          return(<div key={i} style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:10,padding:"10px 0",borderBottom:i<pResult.days.length-1?`1px solid ${VI.border}`:"none"}}>
            <div style={{flex:1,minWidth:0}}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:4,gap:10}}>
                <span style={{fontSize:13,fontWeight:500,color:VI.carvao,textTransform:"capitalize"}}>{fmtShort(d.date)}</span>
                <span style={{fontSize:13,fontWeight:600,color:VI.carvao,flexShrink:0}}>{wh>0?`${wh}h ${wm}m`:`${wm}m`}</span>
              </div>
              <div style={{fontSize:12,color:VI.muted}}>
                Entrada {fmtTime(d.entryTime)}
                {d.breaks.map((b,j)=>` · Pausa ${j+1}: ${fmtTime(b.start)}–${b.end?fmtTime(b.end):"em andamento"}`)}
                {d.exitTime?` · Saída ${fmtTime(d.exitTime)}`:" · ainda em turno"}
                {(!d.exitTime||d.breaks.some(b=>!b.end))&&<span style={{color:VI.red,fontWeight:600}}> · marcação incompleta</span>}
              </div>
            </div>
            <button onClick={()=>openEditDay(d)} title="Corrigir ponto" style={{background:"none",border:`1px solid ${VI.border}`,borderRadius:7,padding:"6px 9px",cursor:"pointer",display:"flex",alignItems:"center",flexShrink:0}}>
              <Icon name="edit" size={13} color={VI.muted}/>
            </button>
          </div>);
        })}
      </div>}

      {editDay&&<Modal onClose={closeEditDay}>
        <MIcon name="clock"/>
        <h2 style={{fontSize:17,fontWeight:600,color:VI.carvao,marginBottom:5}}>Corrigir ponto</h2>
        <p style={{color:VI.muted,fontSize:13,marginBottom:18,textTransform:"capitalize"}}>{pName} · {fmtShort(editDay.date)}</p>

        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:14}}>
          <div><div style={{fontSize:11,color:VI.muted,marginBottom:5,textTransform:"uppercase",letterSpacing:"0.05em"}}>Entrada</div>
            <input type="time" value={editEntry} onChange={e=>setEditEntry(e.target.value)} style={{width:"100%",background:VI.cream,border:`1px solid ${VI.border}`,borderRadius:7,padding:"10px 12px",color:VI.carvao,fontSize:13,fontFamily:"inherit",outline:"none",boxSizing:"border-box"}}/></div>
          <div><div style={{fontSize:11,color:VI.muted,marginBottom:5,textTransform:"uppercase",letterSpacing:"0.05em"}}>Saída</div>
            <input type="time" value={editExit} onChange={e=>setEditExit(e.target.value)} style={{width:"100%",background:VI.cream,border:`1px solid ${VI.border}`,borderRadius:7,padding:"10px 12px",color:VI.carvao,fontSize:13,fontFamily:"inherit",outline:"none",boxSizing:"border-box"}}/></div>
        </div>

        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:8}}>
          <div style={{fontSize:11,color:VI.muted,textTransform:"uppercase",letterSpacing:"0.05em"}}>Pausas</div>
          <button onClick={addEditBreak} style={{background:"none",border:"none",color:VI.terra,fontSize:12,fontWeight:600,cursor:"pointer",fontFamily:"inherit",display:"flex",alignItems:"center",gap:3}}><Icon name="plus" size={12} color={VI.terra}/>Adicionar</button>
        </div>
        {editBreaks.length===0&&<p style={{color:VI.muted,fontSize:12,marginBottom:10}}>Nenhuma pausa registrada.</p>}
        {editBreaks.map((b,i)=>(
          <div key={i} style={{display:"flex",gap:8,alignItems:"center",marginBottom:8}}>
            <input type="time" value={b.start} onChange={e=>updateEditBreak(i,"start",e.target.value)} style={{flex:1,background:VI.cream,border:`1px solid ${VI.border}`,borderRadius:7,padding:"9px 10px",color:VI.carvao,fontSize:13,fontFamily:"inherit",outline:"none",boxSizing:"border-box"}}/>
            <span style={{color:VI.muted,fontSize:12}}>até</span>
            <input type="time" value={b.end} onChange={e=>updateEditBreak(i,"end",e.target.value)} style={{flex:1,background:VI.cream,border:`1px solid ${VI.border}`,borderRadius:7,padding:"9px 10px",color:VI.carvao,fontSize:13,fontFamily:"inherit",outline:"none",boxSizing:"border-box"}}/>
            <button onClick={()=>removeEditBreak(i)} style={{background:"none",border:"none",cursor:"pointer",padding:4,display:"flex",flexShrink:0}}><Icon name="x" size={13} color={VI.muted}/></button>
          </div>
        ))}

        <div style={{display:"flex",gap:8,justifyContent:"flex-end",marginTop:16}}>
          <Btn variant="ghost" onClick={closeEditDay}>Cancelar</Btn>
          <Btn variant="accent" disabled={!editEntry||editSaving} onClick={saveEditDay}>{editSaving?"Salvando…":"Salvar correção"}</Btn>
        </div>
      </Modal>}
    </div>}

    {tab==="stores"&&<div style={{padding:"18px 22px"}}>
      <IntegracoesCard/>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:14}}>
        <div style={{fontSize:11,fontWeight:600,textTransform:"uppercase",letterSpacing:"0.06em",color:VI.muted}}>Lojas ({stores.length})</div>
        <Btn variant="accent" style={{display:"flex",alignItems:"center",gap:5}} onClick={()=>setShowAdd(true)}><Icon name="plus" size={13} color="#fff"/>Nova loja</Btn>
      </div>
      {SECURE&&storeMsg&&!showAdd&&<div style={{background:VI.greenBg,border:`1px solid ${VI.border}`,borderRadius:10,padding:"10px 14px",fontSize:13,color:VI.carvao,marginBottom:12,display:"flex",justifyContent:"space-between",gap:10}}><span>{storeMsg}</span><button onClick={()=>setStoreMsg("")} style={{border:"none",background:"transparent",cursor:"pointer",color:VI.muted}}>✕</button></div>}
      {SECURE&&<p style={{fontSize:12,color:VI.muted,marginBottom:12,lineHeight:1.5}}>Para trocar o PIN de uma loja, use o script <code>trocar-pin</code> (pasta <code>seguranca/</code>). Os PINs não ficam mais salvos no banco.</p>}
      {stores.length===0&&<div style={{textAlign:"center",padding:32,color:VI.muted}}><Icon name="store" size={30} color={VI.border} sw={1}/><p style={{marginTop:10}}>Nenhuma loja cadastrada.</p></div>}
      {stores.map(s=>(
        <div key={s.id} style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,padding:"13px 15px",marginBottom:7,opacity:s.active===false?.55:1}}>
          {editSt?.id===s.id
            ?<div><div style={{display:"flex",gap:8,marginBottom:8}}><Inp value={editSt.name} style={{marginBottom:0,flex:1}} onChange={e=>setEditSt({...editSt,name:e.target.value})} placeholder="Nome"/>{!SECURE&&<Inp value={editSt.pin} style={{marginBottom:0,width:95}} onChange={e=>setEditSt({...editSt,pin:e.target.value})} placeholder="PIN"/>}</div><div style={{display:"flex",gap:8}}><Btn variant="ghost" onClick={()=>setEditSt(null)}>Cancelar</Btn><Btn variant="accent" disabled={saving} onClick={saveEdit}>{saving?"Salvando…":"Salvar"}</Btn></div></div>
            :<div style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                <div><div style={{fontWeight:600,fontSize:14,color:VI.carvao}}>{s.name}</div><div style={{fontSize:12,color:VI.muted,marginTop:2,display:"flex",alignItems:"center",gap:5}}>{SECURE?<span>PIN protegido</span>:<>PIN: <code style={{background:VI.surfaceAlt,padding:"1px 7px",borderRadius:5,letterSpacing:"0.1em",border:`1px solid ${VI.border}`}}>{s.pin}</code></>}{s.active===false&&<span style={{color:VI.red}}>· Inativa</span>}</div></div>
                <div style={{display:"flex",gap:5}}><Btn variant="sm" style={{display:"flex",alignItems:"center",gap:4}} onClick={()=>setTeamStore(s)}><Icon name="users" size={11} color={VI.muted}/>Equipe{(s.roster||[]).length>0?` (${s.roster.length})`:""}</Btn><Btn variant="sm" style={{display:"flex",alignItems:"center",gap:4}} onClick={()=>setEditSt({id:s.id,name:s.name,pin:s.pin})}><Icon name="edit" size={11} color={VI.muted}/>Editar</Btn><Btn variant="sm" style={{color:s.active===false?VI.green:VI.yellow}} onClick={()=>toggleActive(s)}>{s.active===false?"Ativar":"Pausar"}</Btn></div>
              </div>}
        </div>
      ))}
    </div>}

    {showAdd&&<Modal onClose={()=>setShowAdd(false)}><MIcon name="store"/><h2 style={{fontSize:17,fontWeight:600,color:VI.carvao,marginBottom:5}}>Nova loja</h2><p style={{color:VI.muted,fontSize:13,marginBottom:18}}>Defina o nome e o PIN de acesso</p><Inp autoFocus value={newName} placeholder="Nome da loja" onChange={e=>setNewName(e.target.value)}/><div style={{display:"flex",gap:8}}><Inp value={newPin} style={{flex:1}} placeholder={SECURE?`PIN (${MIN_PIN}+ números)`:"PIN (ex: 1234)"} onChange={e=>setNewPin(e.target.value)} onKeyDown={e=>e.key==="Enter"&&addStore()}/>{SECURE&&<Btn variant="ghost" style={{marginBottom:12}} onClick={()=>setNewPin(genPin())}>Gerar</Btn>}</div>{SECURE&&storeMsg&&<p style={{color:VI.red,fontSize:12,marginBottom:10}}>{storeMsg}</p>}<div style={{display:"flex",gap:8,justifyContent:"flex-end"}}><Btn variant="ghost" onClick={()=>setShowAdd(false)}>Cancelar</Btn><Btn variant="accent" disabled={saving||!newName.trim()||!newPin.trim()} onClick={addStore}>{saving?"Salvando…":"Criar loja"}</Btn></div></Modal>}

    {teamStore&&<Modal onClose={()=>{setTeamStore(null);setNewMemberName("");}}>
      <MIcon name="users"/>
      <h2 style={{fontSize:17,fontWeight:600,color:VI.carvao,marginBottom:5}}>Equipe — {teamStore.name}</h2>
      <p style={{color:VI.muted,fontSize:13,marginBottom:18}}>Cadastre as vendedoras que poderão ser selecionadas no registro diário desta loja</p>
      <div style={{display:"flex",gap:8,marginBottom:16}}>
        <Inp style={{marginBottom:0,flex:1}} value={newMemberName} placeholder="Nome da vendedora"
          onChange={e=>setNewMemberName(e.target.value)} onKeyDown={e=>e.key==="Enter"&&addMember()}/>
        <Btn variant="accent" style={{flexShrink:0,display:"flex",alignItems:"center",gap:5}} onClick={addMember}>
          <Icon name="plus" size={13} color="#fff"/>Adicionar
        </Btn>
      </div>
      <label style={{display:"flex",alignItems:"center",gap:8,fontSize:13,color:VI.carvao,marginBottom:14,cursor:"pointer"}}>
        <input type="checkbox" checked={newMemberSells} onChange={e=>setNewMemberSells(e.target.checked)}/>
        Atende vendas (entra na fila de vez). Desmarque para quem só registra ponto.
      </label>
      <div style={{maxHeight:280,overflowY:"auto"}}>
        {(teamStore.roster||[]).length===0&&<p style={{color:VI.muted,fontSize:13,textAlign:"center",padding:"10px 0"}}>Nenhuma vendedora cadastrada</p>}
        {(teamStore.roster||[]).map(m=>(
          <div key={m.id} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"9px 0",borderBottom:`1px solid ${VI.border}`}}>
            <span style={{fontSize:14,color:VI.carvao}}>{m.name}{m.sells===false&&<span style={{marginLeft:8,fontSize:10,background:VI.border,color:VI.muted,borderRadius:10,padding:"2px 7px"}}>só ponto</span>}</span>
            <span style={{display:"flex",gap:6,alignItems:"center"}}>
            <button onClick={()=>toggleSells(m.id)} title="Ativar ou desativar atendimento de vendas"
              style={{background:m.sells===false?"none":VI.carvao,border:`1px solid ${VI.border}`,borderRadius:6,padding:"4px 9px",color:m.sells===false?VI.muted:"#fff",fontSize:11,cursor:"pointer",fontFamily:"inherit"}}>
              Vendas: {m.sells===false?"Não":"Sim"}
            </button>
            <button onClick={()=>removeMember(m.id)}
              style={{background:"none",border:`1px solid ${VI.border}`,borderRadius:6,padding:"4px 9px",color:VI.red,fontSize:11,cursor:"pointer",fontFamily:"inherit",display:"flex",alignItems:"center",gap:4}}>
              <Icon name="x" size={10} color={VI.red}/>Remover
            </button>
            </span>
          </div>
        ))}
      </div>
      <div style={{display:"flex",justifyContent:"flex-end",marginTop:18}}>
        <Btn variant="ghost" onClick={()=>{setTeamStore(null);setNewMemberName("");}}>Fechar</Btn>
      </div>
    </Modal>}
  </AppShell>);
}
function SupervisaoDashboard({onLogout}) {
  const [stores,setStores]=useState([]);
  const [demandsMap,setDemandsMap]=useState({});
  const [sessions,setSessions]=useState({});
  const [now,setNow]=useState(new Date());
  const [detailStore,setDetailStore]=useState(null);
  const [showNew,setShowNew]=useState(false);
  const [newStoreId,setNewStoreId]=useState("");
  const [quickIdx,setQuickIdx]=useState(null);
  const [title,setTitle]=useState("");
  const [description,setDescription]=useState("");
  const [dueDate,setDueDate]=useState("");
  const [dueTime,setDueTime]=useState("");
  const [assignTo,setAssignTo]=useState("");
  const [saving,setSaving]=useState(false);
  const [reservations,setReservations]=useState([]);
  const [supTab,setSupTab]=useState("painel"); // painel | fixas | acomp | pontos
  const [templates,setTemplates]=useState(DEFAULT_FIXED_TASKS);
  const [tplCustom,setTplCustom]=useState(false); // false = ainda usando o padrão do app
  const [tplEdit,setTplEdit]=useState(null);      // rascunho no modal (novo ou existente)
  const [tplSaving,setTplSaving]=useState(false);
  const [tplDelete,setTplDelete]=useState(null);
  const ymd=d=>d.toLocaleDateString("sv-SE"); // YYYY-MM-DD no fuso local
  const [histories,setHistories]=useState({}); // dias encerrados por loja (para Acompanhamento/Pontuação)
  const [histBusy,setHistBusy]=useState(false);
  const [pFrom,setPFrom]=useState(()=>ymd(new Date(Date.now()-6*86400000)));
  const [pTo,setPTo]=useState(()=>ymd(new Date()));

  useEffect(()=>{const t=setInterval(()=>setNow(new Date()),30000);return()=>clearInterval(t);},[]);
  useEffect(()=>{
    const u=onSnapshot(fixedTasksRef(),snap=>{
      const has=snap.exists()&&Array.isArray(snap.data().items);
      setTemplates(has?snap.data().items:DEFAULT_FIXED_TASKS);setTplCustom(has);
    });
    return()=>u();
  },[]);
  useEffect(()=>{const u=onSnapshot(collection(db,"stores"),snap=>{setStores(snap.docs.map(d=>({id:d.id,...d.data()})).filter(s=>s.active!==false).sort((a,b)=>a.name.localeCompare(b.name)));});return()=>u();},[]);
  useEffect(()=>{const u=onSnapshot(reservationsCol(),snap=>{setReservations(snap.docs.map(d=>d.data()));});return()=>u();},[]);
  useEffect(()=>{
    if(stores.length===0)return;
    const us=stores.map(s=>onSnapshot(demandsRef(s.id),snap=>{
      setDemandsMap(prev=>({...prev,[s.id]:snap.exists()?(snap.data().items||[]):[]}));
    }));
    return()=>us.forEach(u=>u());
  },[stores]);
  useEffect(()=>{
    if(stores.length===0)return;
    const us=stores.map(s=>onSnapshot(sessionRef(s.id),snap=>{
      setSessions(prev=>({...prev,[s.id]:snap.exists()?snap.data():{queue:[],services:[]}}));
    }));
    return()=>us.forEach(u=>u());
  },[stores]);

  // Mantém a loja aberta em detalhe sincronizada caso ela mude na lista.
  useEffect(()=>{
    setDetailStore(prev=>{
      if(!prev)return prev;
      return stores.find(s=>s.id===prev.id)||prev;
    });
  },[stores]);

  // Dias já encerrados (histórico) — necessários para Acompanhamento (lojas que
  // já fecharam hoje) e Pontuação (qualquer período). Carrega ao abrir essas abas.
  useEffect(()=>{
    if((supTab!=="acomp"&&supTab!=="pontos")||stores.length===0)return;
    let cancel=false;
    (async()=>{
      setHistBusy(true);
      const data={};
      for(const s of stores){
        const snap=await getDocs(query(historyCol(s.id),orderBy("closedAt","desc")));
        data[s.id]=snap.docs.map(d=>({id:d.id,...d.data()}));
      }
      if(!cancel){setHistories(data);setHistBusy(false);}
    })();
    return()=>{cancel=true;};
  },[supTab,stores]);

  const todayStr=ymd(now);
  // Acompanhamento: tudo de hoje por loja — dia(s) já encerrado(s) + dia em andamento.
  const dayBlocks=(sid)=>{
    const blocks=[];
    (histories[sid]||[]).filter(r=>r.startedAt&&ymd(new Date(r.startedAt))===todayStr)
      .forEach(r=>blocks.push({key:r.id,label:`Dia encerrado às ${fmtTime(r.closedAt)}`,items:r.demands||[]}));
    const live=demandsMap[sid]||[];
    if(live.length>0)blocks.push({key:"live",label:"Dia em andamento",items:live});
    return blocks;
  };
  // Pontuação no período escolhido: dias encerrados + dia atual, se dentro do intervalo.
  const inPeriod=(iso)=>{const t=new Date(iso);return t>=new Date(pFrom+"T00:00:00")&&t<=new Date(pTo+"T23:59:59");};
  const isDone=d=>d.status==="CONCLUIDA_NO_PRAZO"||d.status==="CONCLUIDA_ATRASADA";
  const pontosRows=stores.map(s=>{
    const lists=[];
    (histories[s.id]||[]).forEach(r=>{if(r.startedAt&&inPeriod(r.startedAt))lists.push(r.demands||[]);});
    const live=demandsMap[s.id]||[],liveStart=sessions[s.id]?.startedAt;
    if(live.length&&liveStart&&inPeriod(liveStart))lists.push(live);
    const all=lists.flat();
    const sum=arr=>({n:arr.length,pts:arr.reduce((a,d)=>a+(d.pointsAwarded||0),0)});
    return{
      store:s,days:lists.length,
      cells:templates.map(t=>sum(all.filter(d=>d.type!=="AVULSA"&&matchesTemplate(d,t)&&isDone(d)))),
      avulsas:sum(all.filter(d=>d.type==="AVULSA"&&isDone(d))),
      total:all.reduce((a,d)=>a+(d.pointsAwarded||0),0),
    };
  });

  const countsFor=(sid)=>{
    const items=demandsMap[sid]||[];
    return{
      pendentes:items.filter(d=>d.status==="PENDENTE").length,
      atrasadas:items.filter(d=>d.status==="ATRASADA"||d.status==="ESCALADA").length,
      concluidas:items.filter(d=>d.status==="CONCLUIDA_NO_PRAZO"||d.status==="CONCLUIDA_ATRASADA").length,
    };
  };
  const totals=stores.reduce((a,s)=>{const c=countsFor(s.id);a.pendentes+=c.pendentes;a.atrasadas+=c.atrasadas;a.concluidas+=c.concluidas;return a;},{pendentes:0,atrasadas:0,concluidas:0});

  // KPIs de Fila de Vez (atendimento ao cliente), ao vivo, dia atual.
  const mxQ=(sid)=>{
    const d=sessions[sid]||{queue:[],services:[]};
    const sv=d.services||[],q=d.queue||[];
    const sa=sv.filter(s=>s.isSale).length;
    return{svc:sv.length,sales:sa,conv:sv.length>0?Math.round((sa/sv.length)*100):0,active:q.filter(p=>p.status!=="done").length,startedAt:d.startedAt,queue:q,services:sv};
  };
  const queueTotals=stores.reduce((a,s)=>{const m=mxQ(s.id);a.svc+=m.svc;a.sales+=m.sales;return a;},{svc:0,sales:0});
  const queueConv=queueTotals.svc>0?Math.round((queueTotals.sales/queueTotals.svc)*100):0;

  // Reservas — resumo ao vivo (painel da Supervisão é "hoje", sem filtro de
  // período). Só considera lojas ativas visíveis neste painel.
  const storeIds=stores.map(s=>s.id);
  const resLive=reservations.filter(r=>storeIds.includes(r.storeId)).map(r=>({...r,liveStatus:liveReservationStatus(r,now)}));
  const resTodayConverted=resLive.filter(r=>(r.status==="CONVERTIDA"||r.status==="PARCIAL")&&r.updatedAt&&new Date(r.updatedAt).toDateString()===now.toDateString());
  const resDayList=reservationsForDay(resLive,dayKey(now),true,now);
  const ret30=returnOnTimeStats(resLive.filter(r=>r.createdAt&&new Date(r.createdAt)>=new Date(Date.now()-30*86400000)),now);
  const resSummary={
    ativas:resLive.filter(r=>RESERVATION_OPEN_STATUSES.includes(r.liveStatus)).length,
    venceHoje:resLive.filter(r=>r.liveStatus==="VENCE_HOJE").length,
    vencidas:resLive.filter(r=>r.liveStatus==="VENCIDA").length,
    convertidasHoje:resTodayConverted.length,
    valorHoje:resTodayConverted.reduce((a,r)=>a+(r.convertedTotal||0),0),
  };

  const openNew=(storeId)=>{
    setNewStoreId(storeId||"");setQuickIdx(null);setTitle("");setDescription("");setAssignTo("");
    const d=new Date(Date.now()+2*3600000);
    setDueDate(d.toISOString().slice(0,10));
    setDueTime(`${String(d.getHours()).padStart(2,"0")}:${String(d.getMinutes()).padStart(2,"0")}`);
    setShowNew(true);
  };
  const pickQuick=(i)=>{setQuickIdx(i);setTitle(QUICK_TASKS[i].title);setDescription(QUICK_TASKS[i].description);};

  const createDemand=async()=>{
    if(!newStoreId||!title.trim()||!dueDate||!dueTime)return;
    setSaving(true);
    const dueAt=new Date(`${dueDate}T${dueTime}:00`).toISOString();
    const current=demandsMap[newStoreId]||[];
    // Demandas avulsas fecham direto quando a loja marca como realizada.
    const now=new Date().toISOString();
    const item={id:uid(),type:"AVULSA",title:title.trim(),description:description.trim(),points:TASK_POINTS.AVULSA,assignedTo:assignTo||null,sentBy:"Supervisão",requestedAt:now,createdAt:now,completedAt:null,dueAt,status:"PENDENTE",note:"",pointsAwarded:0,completedBy:null};
    await setDoc(demandsRef(newStoreId),{items:[...current,item],updatedAt:serverTimestamp()});
    setSaving(false);setShowNew(false);
  };

  // Cadastro central das tarefas fixas (iguais para todas as lojas).
  const saveTemplates=async(list)=>{
    try{await setDoc(fixedTasksRef(),{items:list,updatedAt:serverTimestamp()});}
    catch(err){
      console.error("tarefasFixas:",err);
      alert("Não foi possível salvar as tarefas fixas ("+(err.code||err.message)+"). Se for 'permission-denied', as regras do Firestore precisam permitir escrita em config/tarefasFixas.");
    }
  };
  const newTpl=()=>setTplEdit({id:null,type:"ABERTURA",title:"",description:"",points:TASK_POINTS.AVULSA,mode:"clock",minutes:30,clock:"10:00"});
  const submitTpl=async()=>{
    const d=tplEdit;if(!d||!d.title.trim())return;
    setTplSaving(true);
    const item={id:d.id||`T_${uid()}`,type:d.type,title:d.title.trim(),description:(d.description||"").trim(),points:Number(d.points)||0,mode:d.mode,minutes:Number(d.minutes)||0,clock:d.clock||""};
    const list=d.id?templates.map(t=>t.id===d.id?item:t):[...templates,item];
    await saveTemplates(list);
    setTplSaving(false);setTplEdit(null);
  };
  const removeTpl=async(id)=>{await saveTemplates(templates.filter(t=>t.id!==id));setTplDelete(null);};
  const resetTpl=async()=>{await deleteDoc(fixedTasksRef());};

  if(detailStore){
    const items=demandsMap[detailStore.id]||[];
    const groups={
      atrasadas:items.filter(d=>d.status==="ATRASADA"||d.status==="ESCALADA"),
      pendentes:items.filter(d=>d.status==="PENDENTE").sort((a,b)=>new Date(a.dueAt)-new Date(b.dueAt)),
      concluidas:items.filter(d=>d.status==="CONCLUIDA_NO_PRAZO"||d.status==="CONCLUIDA_ATRASADA"),
    };
    const q=mxQ(detailStore.id);
    return(<AppShell>
      <Topbar title={detailStore.name} sub="Demandas e relatório do dia"
        actions={<>
          <Btn variant="ghost" style={{display:"flex",alignItems:"center",gap:5}} onClick={()=>setDetailStore(null)}><Icon name="back" size={13} color={VI.muted}/>Painel</Btn>
          <Btn variant="ghost" style={{display:"flex",alignItems:"center",gap:5}} onClick={()=>exportPDF(detailStore.name,q.queue,q.services,q.startedAt,items)}><Icon name="print" size={13} color={VI.muted}/>PDF</Btn>
          <Btn variant="accent" style={{display:"flex",alignItems:"center",gap:5}} onClick={()=>openNew(detailStore.id)}><Icon name="plus" size={13} color="#fff"/>Nova demanda</Btn>
        </>}/>
      <StatsRow items={[{num:q.svc,label:"Atendimentos"},{num:q.sales,label:"Vendas",color:VI.green},{num:`${q.conv}%`,label:"Conversão"},{num:q.active,label:"Em turno"}]}/>
      <div style={{padding:"14px 22px 0"}}>
        <div style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,padding:"13px 15px",marginBottom:18}}>
          <div style={{fontSize:11,fontWeight:600,textTransform:"uppercase",letterSpacing:"0.06em",color:VI.muted,marginBottom:8}}>Acompanhamento das tarefas — limite × conclusão</div>
          <TaskTrackTable items={items} now={now}/>
        </div>
        {groups.atrasadas.length>0&&<TaskSection title="Atrasadas" items={groups.atrasadas} now={now}/>}
        <TaskSection title="Pendentes" items={groups.pendentes} now={now} empty="Nenhuma tarefa pendente"/>
        {groups.concluidas.length>0&&<TaskSection title="Concluídas hoje" items={groups.concluidas} now={now} dim/>}
      </div>
      <div style={{padding:"6px 22px 0"}}>
        <div style={{fontSize:11,fontWeight:600,textTransform:"uppercase",letterSpacing:"0.06em",color:VI.muted,marginTop:16}}>Relatório do dia</div>
      </div>
      <ReportView services={q.services} queue={q.queue} tSvc={q.svc} tSales={q.sales} conv={q.conv} demands={items}/>
      {showNew&&<NewDemandModal stores={stores} storeId={newStoreId} setStoreId={setNewStoreId}
        quickIdx={quickIdx} onPickQuick={pickQuick}
        title={title} setTitle={setTitle} description={description} setDescription={setDescription}
        dueDate={dueDate} setDueDate={setDueDate} dueTime={dueTime} setDueTime={setDueTime}
        assignTo={assignTo} setAssignTo={setAssignTo}
        saving={saving} onCancel={()=>setShowNew(false)} onCreate={createDemand}/>}
    </AppShell>);
  }

  const alertCount=totals.atrasadas+resSummary.vencidas;

  return(<AppShell>
    <Topbar title="Supervisão" sub={<span style={{textTransform:"capitalize"}}>{fmtDate(now)}</span>}
      actions={<>
        <Btn variant="accent" style={{display:"flex",alignItems:"center",gap:5}} onClick={()=>openNew("")}><Icon name="plus" size={13} color="#fff"/>Nova demanda</Btn>
        <Btn variant="ghost" style={{padding:"9px 10px",display:"flex",alignItems:"center"}} onClick={onLogout}><Icon name="logout" size={13} color={VI.muted}/></Btn>
      </>}/>

    <div style={{display:"flex",gap:6,padding:"10px 22px",borderBottom:`1px solid ${VI.border}`,background:VI.surface,overflowX:"auto"}}>
      {SUP_TABS.map(t=>{
        const active=supTab===t.id;
        return(<button key={t.id} onClick={()=>setSupTab(t.id)}
          style={{display:"flex",alignItems:"center",gap:5,padding:"7px 12px",borderRadius:8,flex:1,justifyContent:"center",
                  border:`1px solid ${active?VI.terra:VI.border}`,background:active?`${VI.terra}12`:"transparent",
                  color:active?VI.terra:VI.muted,fontSize:12,fontWeight:active?600:500,
                  cursor:"pointer",fontFamily:"inherit",flexShrink:0,whiteSpace:"nowrap"}}>
          <Icon name={t.icon} size={13} color={active?VI.terra:VI.muted}/>{t.label}
        </button>);
      })}
    </div>

    {supTab==="fixas"&&<div style={{padding:"18px 22px 40px"}}>
      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:10,marginBottom:6}}>
        <span style={{fontSize:11,fontWeight:600,textTransform:"uppercase",letterSpacing:"0.06em",color:VI.muted}}>Tarefas fixas — todas as lojas</span>
        <Btn variant="accent" style={{display:"flex",alignItems:"center",gap:5}} onClick={newTpl}><Icon name="plus" size={13} color="#fff"/>Nova tarefa fixa</Btn>
      </div>
      <p style={{fontSize:12,color:VI.muted,marginBottom:14,lineHeight:1.5}}>
        Estas tarefas aparecem automaticamente na aba Tarefas de cada loja, com o horário limite abaixo. Alterações valem para as tarefas ainda em aberto hoje e para os próximos dias; o que já foi concluído não muda.
        {!tplCustom&&" Hoje o app está usando o checklist padrão — ao salvar qualquer alteração, a lista passa a ser a sua."}
      </p>
      {templates.length===0&&<div style={{textAlign:"center",padding:"30px 20px",color:VI.muted,fontSize:13}}>Nenhuma tarefa fixa cadastrada. As lojas ficam só com as demandas avulsas.</div>}
      {templates.map(t=>{
        const meta=DEMAND_TYPES[t.type]||DEMAND_TYPES.ABERTURA;
        return(<div key={t.id} style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:10,display:"flex",overflow:"hidden",marginBottom:7}}>
          <div style={{width:3,flexShrink:0,background:meta.color}}/>
          <div style={{flex:1,padding:"11px 13px",minWidth:0}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",gap:10}}>
              <div style={{minWidth:0}}>
                <div style={{fontSize:14,fontWeight:600,color:VI.carvao}}>{t.title}</div>
                <div style={{fontSize:11,color:VI.muted,marginTop:2}}>{meta.label} · {describeDeadline(t)} · {t.points} pts</div>
                {t.description&&<div style={{fontSize:12,color:VI.muted,marginTop:4}}>{t.description}</div>}
              </div>
              <div style={{display:"flex",gap:4,flexShrink:0}}>
                <button onClick={()=>setTplEdit({...t})} title="Editar" style={{background:"none",border:"none",cursor:"pointer",padding:5,display:"flex"}}><Icon name="edit" size={14} color={VI.muted}/></button>
                <button onClick={()=>setTplDelete(t.id)} title="Remover" style={{background:"none",border:"none",cursor:"pointer",padding:5,display:"flex"}}><Icon name="x" size={14} color={VI.red}/></button>
              </div>
            </div>
            {tplDelete===t.id&&<div style={{display:"flex",alignItems:"center",gap:8,marginTop:9,paddingTop:9,borderTop:`1px solid ${VI.border}`}}>
              <span style={{fontSize:12,color:VI.carvao,flex:1}}>Remover das lojas? (as já concluídas ficam no histórico)</span>
              <Btn variant="ghost" onClick={()=>setTplDelete(null)}>Não</Btn>
              <Btn variant="danger" onClick={()=>removeTpl(t.id)}>Remover</Btn>
            </div>}
          </div>
        </div>);
      })}
      {tplCustom&&<Btn variant="sm" style={{marginTop:8}} onClick={resetTpl}>Restaurar checklist padrão</Btn>}
    </div>}

    {supTab==="acomp"&&<div style={{padding:"18px 22px 40px"}}>
      <div style={{fontSize:11,fontWeight:600,textTransform:"uppercase",letterSpacing:"0.06em",color:VI.muted,marginBottom:10}}>Acompanhamento por loja — hoje</div>
      <p style={{fontSize:12,color:VI.muted,marginBottom:12,lineHeight:1.5}}>Todas as lojas ativas, abertas ou não, e todo o dia de hoje — inclusive lojas que já encerraram.</p>
      {stores.length===0&&<div style={{textAlign:"center",padding:"30px",color:VI.muted,fontSize:13}}>Nenhuma loja cadastrada.</div>}
      {stores.map(s=>{
        const blocks=dayBlocks(s.id);
        const all=blocks.flatMap(b=>b.items);
        const done=all.filter(d=>d.status==="CONCLUIDA_NO_PRAZO"||d.status==="CONCLUIDA_ATRASADA").length;
        return(<div key={s.id} style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,padding:"13px 15px",marginBottom:10}}>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:8}}>
            <span style={{fontSize:14,fontWeight:600,color:VI.carvao}}>{s.name}</span>
            <span style={{fontSize:11,color:VI.muted}}>{blocks.length===0?"Não abriu hoje":`${done} concluída${done!==1?"s":""} · ${all.length-done} em aberto`}</span>
          </div>
          {blocks.length===0&&<div>
            <div style={{fontSize:11,color:VI.muted,marginBottom:6}}>Loja ainda não iniciou o dia — tarefas previstas:</div>
            {templates.map(t=><div key={t.id} style={{display:"flex",justifyContent:"space-between",gap:8,fontSize:12,padding:"6px 0",borderBottom:`1px solid ${VI.surfaceAlt}`}}>
              <span style={{color:VI.carvao}}>{t.title}</span><span style={{color:VI.muted}}>{describeDeadline(t)}</span>
            </div>)}
          </div>}
          {blocks.map(b=><div key={b.key} style={{marginTop:blocks.length>1?8:0}}>
            {blocks.length>1&&<div style={{fontSize:10,fontWeight:600,textTransform:"uppercase",color:VI.muted,marginBottom:4}}>{b.label}</div>}
            {blocks.length===1&&b.key!=="live"&&<div style={{fontSize:10,fontWeight:600,textTransform:"uppercase",color:VI.muted,marginBottom:4}}>{b.label}</div>}
            <TaskTrackTable items={b.items} now={now}/>
          </div>)}
        </div>);
      })}
    </div>}

    {supTab==="pontos"&&<div style={{padding:"18px 22px 40px"}}>
      <div style={{fontSize:11,fontWeight:600,textTransform:"uppercase",letterSpacing:"0.06em",color:VI.muted,marginBottom:10}}>Tabela de pontuação das tarefas</div>
      <div style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,padding:"6px 14px",marginBottom:14,overflowX:"auto"}}>
        <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
          <thead><tr>{["Tarefa","Limite","No prazo","Atrasada"].map((h,i)=><th key={h} style={{textAlign:i>1?"right":"left",padding:"8px 4px",fontSize:10,textTransform:"uppercase",letterSpacing:"0.05em",color:VI.muted,fontWeight:600,borderBottom:`1px solid ${VI.border}`}}>{h}</th>)}</tr></thead>
          <tbody>
            {templates.map(t=>(<tr key={t.id}>
              <td style={{padding:"8px 4px",color:VI.carvao,borderBottom:`1px solid ${VI.surfaceAlt}`}}>{t.title}<div style={{fontSize:10,color:VI.muted}}>{(DEMAND_TYPES[t.type]||DEMAND_TYPES.ABERTURA).label}</div></td>
              <td style={{padding:"8px 4px",color:VI.muted,borderBottom:`1px solid ${VI.surfaceAlt}`}}>{describeDeadline(t)}</td>
              <td style={{padding:"8px 4px",textAlign:"right",fontWeight:700,color:VI.green,borderBottom:`1px solid ${VI.surfaceAlt}`}}>{t.points}</td>
              <td style={{padding:"8px 4px",textAlign:"right",fontWeight:700,color:VI.yellow,borderBottom:`1px solid ${VI.surfaceAlt}`}}>{Math.round((Number(t.points)||0)*TASK_SCORE.LATE_RATIO)}</td>
            </tr>))}
            <tr><td style={{padding:"8px 4px",color:VI.carvao}}>Demanda avulsa<div style={{fontSize:10,color:VI.muted}}>prazo definido na criação</div></td><td style={{padding:"8px 4px",color:VI.muted}}>—</td><td style={{padding:"8px 4px",textAlign:"right",fontWeight:700,color:VI.green}}>{TASK_POINTS.AVULSA}</td><td style={{padding:"8px 4px",textAlign:"right",fontWeight:700,color:VI.yellow}}>{Math.round(TASK_POINTS.AVULSA*TASK_SCORE.LATE_RATIO)}</td></tr>
          </tbody>
        </table>
        <div style={{fontSize:11,color:VI.muted,padding:"10px 0 8px",lineHeight:1.6}}>
          Atraso paga {Math.round(TASK_SCORE.LATE_RATIO*100)}% do valor. Observação preenchida: +{TASK_SCORE.QUALITY_BONUS} pts. Todas as tarefas de Abertura (ou de Fechamento) no prazo: +{TASK_SCORE.PERFECT} pts de bônus, uma vez por grupo.
        </div>
      </div>

      <div style={{fontSize:11,fontWeight:600,textTransform:"uppercase",letterSpacing:"0.06em",color:VI.muted,marginBottom:10}}>Pontos conquistados por loja</div>
      <div style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,padding:"12px 14px",marginBottom:10}}>
        <div style={{display:"flex",flexWrap:"wrap",gap:7,marginBottom:10}}>
          {[["Hoje",0],["7 dias",6],["30 dias",29]].map(([l,n])=>{
            const f=ymd(new Date(Date.now()-n*86400000));
            const active=pFrom===f&&pTo===todayStr;
            return(<button key={l} onClick={()=>{setPFrom(f);setPTo(todayStr);}} style={{background:active?`${VI.terra}18`:"transparent",border:`1px solid ${active?VI.terra:VI.border}`,borderRadius:20,padding:"5px 12px",color:active?VI.terra:VI.muted,fontSize:12,cursor:"pointer",fontFamily:"inherit",fontWeight:active?600:400}}>{l}</button>);
          })}
          <button onClick={()=>{const d=new Date();setPFrom(ymd(new Date(d.getFullYear(),d.getMonth(),1)));setPTo(todayStr);}} style={{background:"transparent",border:`1px solid ${VI.border}`,borderRadius:20,padding:"5px 12px",color:VI.muted,fontSize:12,cursor:"pointer",fontFamily:"inherit"}}>Este mês</button>
        </div>
        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10}}>
          <div><div style={{fontSize:10,color:VI.muted,marginBottom:4,textTransform:"uppercase"}}>De</div>
            <input type="date" value={pFrom} max={pTo} onChange={e=>setPFrom(e.target.value)} style={{width:"100%",background:VI.cream,border:`1px solid ${VI.border}`,borderRadius:7,padding:"9px 11px",color:VI.carvao,fontSize:13,fontFamily:"inherit",boxSizing:"border-box"}}/></div>
          <div><div style={{fontSize:10,color:VI.muted,marginBottom:4,textTransform:"uppercase"}}>Até</div>
            <input type="date" value={pTo} min={pFrom} onChange={e=>setPTo(e.target.value)} style={{width:"100%",background:VI.cream,border:`1px solid ${VI.border}`,borderRadius:7,padding:"9px 11px",color:VI.carvao,fontSize:13,fontFamily:"inherit",boxSizing:"border-box"}}/></div>
        </div>
      </div>
      <div style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,padding:"6px 14px",overflowX:"auto"}}>
        <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
          <thead><tr>
            <th style={{textAlign:"left",padding:"8px 4px",fontSize:10,textTransform:"uppercase",color:VI.muted,fontWeight:600,borderBottom:`1px solid ${VI.border}`}}>Loja</th>
            {templates.map(t=><th key={t.id} style={{textAlign:"center",padding:"8px 4px",fontSize:9,textTransform:"uppercase",color:VI.muted,fontWeight:600,borderBottom:`1px solid ${VI.border}`,minWidth:54}}>{t.title}</th>)}
            <th style={{textAlign:"center",padding:"8px 4px",fontSize:9,textTransform:"uppercase",color:VI.muted,fontWeight:600,borderBottom:`1px solid ${VI.border}`}}>Avulsas</th>
            <th style={{textAlign:"right",padding:"8px 4px",fontSize:10,textTransform:"uppercase",color:VI.muted,fontWeight:600,borderBottom:`1px solid ${VI.border}`}}>Total</th>
          </tr></thead>
          <tbody>
            {pontosRows.map(r=>(<tr key={r.store.id}>
              <td style={{padding:"8px 4px",fontWeight:600,color:VI.carvao,borderBottom:`1px solid ${VI.surfaceAlt}`}}>{r.store.name}<div style={{fontSize:10,color:VI.muted,fontWeight:400}}>{r.days} dia{r.days!==1?"s":""}</div></td>
              {r.cells.map((c,i)=>(<td key={i} style={{padding:"8px 4px",textAlign:"center",borderBottom:`1px solid ${VI.surfaceAlt}`,fontWeight:c.n?700:400,color:c.n?VI.green:VI.border}}>{c.n?c.pts:"—"}{c.n>1&&<div style={{fontSize:9,color:VI.muted,fontWeight:400}}>{c.n}×</div>}</td>))}
              <td style={{padding:"8px 4px",textAlign:"center",borderBottom:`1px solid ${VI.surfaceAlt}`,color:r.avulsas.n?VI.green:VI.border,fontWeight:r.avulsas.n?700:400}}>{r.avulsas.n?r.avulsas.pts:"—"}</td>
              <td style={{padding:"8px 4px",textAlign:"right",fontWeight:700,color:VI.carvao,borderBottom:`1px solid ${VI.surfaceAlt}`}}>{r.total}</td>
            </tr>))}
            <tr><td style={{padding:"8px 4px",fontWeight:700,color:VI.carvao}}>Total</td><td colSpan={templates.length+1}/><td style={{padding:"8px 4px",textAlign:"right",fontWeight:700,color:VI.terra}}>{pontosRows.reduce((a,r)=>a+r.total,0)}</td></tr>
          </tbody>
        </table>
        {histBusy&&<div style={{fontSize:11,color:VI.muted,padding:"6px 0"}}>Carregando histórico…</div>}
      </div>
    </div>}

    {supTab==="painel"&&<>
    {alertCount>0&&<div style={{margin:"14px 22px 0",background:VI.redBg,border:`1px solid ${VI.red}44`,borderRadius:10,padding:"11px 15px",display:"flex",alignItems:"center",gap:9}}>
      <Icon name="bell" size={15} color={VI.red}/>
      <span style={{fontSize:12,color:VI.carvao}}>
        {totals.atrasadas>0&&`${totals.atrasadas} tarefa${totals.atrasadas>1?"s":""} atrasada${totals.atrasadas>1?"s":""}`}
        {totals.atrasadas>0&&resSummary.vencidas>0&&" · "}
        {resSummary.vencidas>0&&`${resSummary.vencidas} reserva${resSummary.vencidas>1?"s":""} vencida${resSummary.vencidas>1?"s":""}`}
        {" "}precisam de atenção.
      </span>
    </div>}

    <div style={{padding:"18px 22px 0"}}>
      <div style={{fontSize:11,fontWeight:600,textTransform:"uppercase",letterSpacing:"0.06em",color:VI.muted,marginBottom:10}}>Painel do dia</div>
      <div style={{display:"flex",flexDirection:"column",gap:10}}>

        <div style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,overflow:"hidden",display:"flex"}}>
          <div style={{width:4,flexShrink:0,background:VI.terra}}/>
          <div style={{flex:1,padding:"13px 15px"}}>
            <div style={{display:"flex",alignItems:"center",gap:7,marginBottom:11}}>
              <Icon name="list" size={14} color={VI.terra}/>
              <span style={{fontSize:13,fontWeight:600,color:VI.carvao}}>Tarefas das lojas</span>
            </div>
            <div style={{display:"grid",gridTemplateColumns:"repeat(3,1fr)",gap:8}}>
              {[{num:totals.pendentes,label:"Pendentes"},{num:totals.atrasadas,label:"Atrasadas",color:totals.atrasadas?VI.red:VI.carvao},{num:totals.concluidas,label:"Concluídas",color:VI.green}].map((s,i)=>(
                <div key={i} style={{textAlign:"center"}}>
                  <div style={{fontSize:20,fontWeight:700,color:s.color||VI.carvao,letterSpacing:"-0.02em",lineHeight:1}}>{s.num}</div>
                  <div style={{fontSize:9,color:VI.muted,textTransform:"uppercase",marginTop:4}}>{s.label}</div>
                </div>
              ))}
            </div>
          </div>
        </div>

        <div style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,overflow:"hidden",display:"flex"}}>
          <div style={{width:4,flexShrink:0,background:VI.gold}}/>
          <div style={{flex:1,padding:"13px 15px"}}>
            <div style={{display:"flex",alignItems:"center",gap:7,marginBottom:11}}>
              <Icon name="users" size={14} color={VI.gold}/>
              <span style={{fontSize:13,fontWeight:600,color:VI.carvao}}>Fila de vez — hoje</span>
            </div>
            <div style={{display:"grid",gridTemplateColumns:"repeat(3,1fr)",gap:8}}>
              {[{num:queueTotals.svc,label:"Atendimentos"},{num:queueTotals.sales,label:"Vendas",color:VI.green},{num:`${queueConv}%`,label:"Conversão",color:queueConv>=60?VI.green:queueConv>=40?VI.yellow:VI.red}].map((s,i)=>(
                <div key={i} style={{textAlign:"center"}}>
                  <div style={{fontSize:20,fontWeight:700,color:s.color||VI.carvao,letterSpacing:"-0.02em",lineHeight:1}}>{s.num}</div>
                  <div style={{fontSize:9,color:VI.muted,textTransform:"uppercase",marginTop:4}}>{s.label}</div>
                </div>
              ))}
            </div>
          </div>
        </div>

        <div style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,overflow:"hidden",display:"flex"}}>
          <div style={{width:4,flexShrink:0,background:"#2563eb"}}/>
          <div style={{flex:1,padding:"13px 15px"}}>
            <div style={{display:"flex",alignItems:"center",gap:7,marginBottom:11}}>
              <Icon name="bookmark" size={14} color="#2563eb"/>
              <span style={{fontSize:13,fontWeight:600,color:VI.carvao}}>Reservas — agora</span>
            </div>
            <div style={{display:"grid",gridTemplateColumns:"repeat(5,1fr)",gap:6}}>
              {[
                {num:resSummary.ativas,label:"Ativas"},
                {num:resSummary.venceHoje,label:"Vence hoje",color:resSummary.venceHoje>0?VI.yellow:VI.carvao},
                {num:resSummary.vencidas,label:"Vencidas",color:resSummary.vencidas>0?VI.red:VI.carvao},
                {num:resSummary.convertidasHoje,label:"Vendidas",color:VI.green},
                {num:`R$ ${resSummary.valorHoje.toFixed(0)}`,label:"Valor hoje",color:VI.green},
              ].map((s,i)=>(
                <div key={i} style={{textAlign:"center"}}>
                  <div style={{fontSize:16,fontWeight:700,color:s.color||VI.carvao,letterSpacing:"-0.02em",lineHeight:1}}>{s.num}</div>
                  <div style={{fontSize:8,color:VI.muted,textTransform:"uppercase",marginTop:4}}>{s.label}</div>
                </div>
              ))}
            </div>
            <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:8,flexWrap:"wrap",marginTop:12,paddingTop:10,borderTop:`1px solid ${VI.border}`}}>
              <span style={{fontSize:11,color:VI.muted}}>Retornos no prazo (30 dias): <strong style={{color:VI.carvao}}>{ret30.base>0?`${ret30.pct}% (${ret30.onTime}/${ret30.base})`:"—"}</strong></span>
              <div style={{display:"flex",gap:6}}>
                <Btn variant="sm" disabled={!resDayList.length} onClick={()=>exportReservationsCSV(resDayList,`reservas_hoje_${dayKey(now)}.csv`)}>Planilha do dia</Btn>
                <Btn variant="sm" disabled={!resDayList.length} onClick={()=>exportReservationsPDF(resDayList,{title:"Reservas e retornos — todas as lojas",subtitle:`Retornos de hoje (${fmtShort(now.toISOString())}) + em aberto de dias anteriores`})}>PDF</Btn>
              </div>
            </div>
          </div>
        </div>

      </div>
    </div>

    <div style={{padding:"22px 22px 40px"}}>
      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:10}}>
        <span style={{fontSize:11,fontWeight:600,textTransform:"uppercase",letterSpacing:"0.06em",color:VI.muted}}>Lojas</span>
        <span style={{fontSize:11,background:VI.surfaceAlt,color:VI.muted,padding:"2px 8px",borderRadius:99,border:`1px solid ${VI.border}`}}>{stores.length}</span>
      </div>
      {stores.length===0&&<div style={{textAlign:"center",padding:"40px 20px",color:VI.muted}}><Icon name="store" size={32} color={VI.border} sw={1}/><p style={{marginTop:10}}>Nenhuma loja cadastrada.</p></div>}
      {stores.map(s=>{
        const c=countsFor(s.id);
        const q=mxQ(s.id);
        const qc=q.conv>=60?VI.green:q.conv>=40?VI.yellow:VI.red;
        const barColor=c.atrasadas>0?VI.red:q.active>0?VI.green:VI.border;
        return(<div key={s.id} onClick={()=>setDetailStore(s)}
          style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,marginBottom:7,cursor:"pointer",transition:"border-color .2s",display:"flex",overflow:"hidden"}}
          onMouseEnter={e=>e.currentTarget.style.borderColor=VI.terra}
          onMouseLeave={e=>e.currentTarget.style.borderColor=VI.border}>
          <div style={{width:3,flexShrink:0,background:barColor}}/>
          <div style={{flex:1,padding:"13px 16px",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
            <div>
              <div style={{fontWeight:600,fontSize:14,color:VI.carvao}}>{s.name}</div>
              {q.active>0?<div style={{fontSize:11,color:VI.muted,marginTop:2,display:"flex",alignItems:"center",gap:4}}><span style={{width:5,height:5,borderRadius:"50%",background:VI.green,display:"inline-block"}}/>{q.active} em turno · desde {fmtTime(q.startedAt)}</div>
                :<div style={{fontSize:11,color:VI.muted,marginTop:2}}>Sem atividade</div>}
            </div>
            <div style={{display:"flex",alignItems:"center",gap:10}}>
              {q.svc>0&&<div style={{display:"flex",gap:14}}>{[{v:q.svc,l:"Atend."},{v:q.sales,l:"Vendas",c:VI.green},{v:`${q.conv}%`,l:"Conv.",c:qc}].map(({v,l,c})=><div key={l} style={{textAlign:"center"}}><div style={{fontSize:18,fontWeight:700,color:c||VI.carvao,letterSpacing:"-0.02em"}}>{v}</div><div style={{fontSize:10,color:VI.muted,textTransform:"uppercase"}}>{l}</div></div>)}</div>}
              {c.atrasadas>0&&<span style={{fontSize:11,fontWeight:700,padding:"3px 9px",borderRadius:5,background:VI.redBg,color:VI.red}}>{c.atrasadas} atrasada{c.atrasadas>1?"s":""}</span>}
              <span style={{fontSize:12,color:VI.muted}}>{c.pendentes} pendente{c.pendentes!==1?"s":""}</span>
              <Icon name="chevR" size={15} color={VI.border}/>
            </div>
          </div>
        </div>);
      })}
    </div>
    </>}
    {showNew&&<NewDemandModal stores={stores} storeId={newStoreId} setStoreId={setNewStoreId}
      quickIdx={quickIdx} onPickQuick={pickQuick}
      title={title} setTitle={setTitle} description={description} setDescription={setDescription}
      dueDate={dueDate} setDueDate={setDueDate} dueTime={dueTime} setDueTime={setDueTime}
      assignTo={assignTo} setAssignTo={setAssignTo}
      saving={saving} onCancel={()=>setShowNew(false)} onCreate={createDemand}/>}
    {tplEdit&&<FixedTaskModal draft={tplEdit} setDraft={setTplEdit} saving={tplSaving} onCancel={()=>setTplEdit(null)} onSave={submitTpl}/>}
  </AppShell>);
}

const SUP_TABS=[
  {id:"painel",label:"Painel",icon:"chart"},
  {id:"fixas",label:"Tarefas fixas",icon:"list"},
  {id:"acomp",label:"Acompanhamento",icon:"check"},
  {id:"pontos",label:"Pontuação",icon:"star"},
];

// Cadastro/edição de uma tarefa fixa (vale para todas as lojas).
function FixedTaskModal({draft,setDraft,saving,onCancel,onSave}){
  const set=(k,v)=>setDraft(d=>({...d,[k]:v}));
  const valid=draft.title.trim()&&(draft.mode==="clock"?!!draft.clock:Number(draft.minutes)>=0)&&Number(draft.points)>=0;
  const sel={display:"block",width:"100%",background:VI.cream,border:`1px solid ${VI.border}`,borderRadius:8,padding:"11px 14px",fontSize:14,fontFamily:"inherit",marginBottom:12,cursor:"pointer",color:VI.carvao};
  const lbl={fontSize:11,color:VI.muted,marginBottom:5,textTransform:"uppercase",letterSpacing:"0.05em"};
  return(<Modal onClose={onCancel}>
    <MIcon name="list"/>
    <h2 style={{fontSize:17,fontWeight:600,color:VI.carvao,marginBottom:5}}>{draft.id?"Editar tarefa fixa":"Nova tarefa fixa"}</h2>
    <p style={{color:VI.muted,fontSize:13,marginBottom:16}}>Vale para todas as lojas. Cada loja registra a própria conclusão.</p>
    <Inp placeholder="Título da tarefa" value={draft.title} onChange={e=>set("title",e.target.value)}/>
    <Inp placeholder="Descrição (opcional)" value={draft.description} onChange={e=>set("description",e.target.value)}/>
    <div style={lbl}>Grupo</div>
    <select value={draft.type} onChange={e=>set("type",e.target.value)} style={sel}>
      <option value="ABERTURA">Abertura</option>
      <option value="FECHAMENTO">Fechamento</option>
    </select>
    <div style={lbl}>Horário limite</div>
    <select value={draft.mode} onChange={e=>set("mode",e.target.value)} style={sel}>
      {Object.entries(DEADLINE_MODES).map(([k,v])=><option key={k} value={k}>{v}</option>)}
    </select>
    {draft.mode==="clock"
      ?<input type="time" value={draft.clock||""} onChange={e=>set("clock",e.target.value)} style={{...sel,cursor:"text"}}/>
      :<Inp type="number" min="0" placeholder="Minutos" value={draft.minutes} onChange={e=>set("minutes",e.target.value)}/>}
    <div style={lbl}>Pontos (no prazo)</div>
    <Inp type="number" min="0" value={draft.points} onChange={e=>set("points",e.target.value)}/>
    <div style={{display:"flex",gap:8,justifyContent:"flex-end",marginTop:4}}>
      <Btn variant="ghost" onClick={onCancel}>Cancelar</Btn>
      <Btn variant="accent" disabled={!valid||saving} onClick={onSave}>{saving?"Salvando…":"Salvar"}</Btn>
    </div>
  </Modal>);
}

// Tabela de acompanhamento de uma loja: limite × horário efetivo × situação.
function TaskTrackTable({items,now}){
  const rows=[...items].sort((a,b)=>new Date(a.dueAt)-new Date(b.dueAt));
  if(rows.length===0)return <div style={{fontSize:12,color:VI.muted,padding:"6px 0"}}>Sem tarefas hoje (o dia ainda não foi iniciado).</div>;
  const th={textAlign:"left",padding:"6px 4px",fontSize:10,textTransform:"uppercase",letterSpacing:"0.05em",color:VI.muted,fontWeight:600,borderBottom:`1px solid ${VI.border}`};
  const td={padding:"7px 4px",borderBottom:`1px solid ${VI.surfaceAlt}`,fontSize:12,color:VI.carvao};
  return(<div style={{overflowX:"auto"}}><table style={{width:"100%",borderCollapse:"collapse"}}>
    <thead><tr><th style={th}>Tarefa</th><th style={th}>Limite</th><th style={th}>Concluída</th><th style={th}>Situação</th><th style={{...th,textAlign:"right"}}>Pts</th></tr></thead>
    <tbody>{rows.map(d=>{
      const done=d.status==="CONCLUIDA_NO_PRAZO"||d.status==="CONCLUIDA_ATRASADA";
      const overdueOpen=!done&&new Date(d.dueAt)<now;
      const lateMin=done?Math.round((new Date(d.completedAt)-new Date(d.dueAt))/60000):0;
      const label=done?(d.status==="CONCLUIDA_NO_PRAZO"?"No prazo":`Atrasou ${Math.max(lateMin,1)}min`):(overdueOpen?"Atrasada":"Pendente");
      const meta=done?(d.status==="CONCLUIDA_NO_PRAZO"?TASK_STATUS.CONCLUIDA_NO_PRAZO:TASK_STATUS.CONCLUIDA_ATRASADA):(overdueOpen?TASK_STATUS.ATRASADA:TASK_STATUS.PENDENTE);
      return(<tr key={d.id}>
        <td style={td}>{d.title}{d.type==="AVULSA"&&<span style={{marginLeft:6,fontSize:9,color:VI.terra,fontWeight:700,textTransform:"uppercase"}}>avulsa</span>}{done&&d.completedBy&&<div style={{fontSize:10,color:VI.muted}}>por {d.completedBy}</div>}</td>
        <td style={td}>{fmtTime(d.dueAt)}</td>
        <td style={td}>{done?fmtTime(d.completedAt):"—"}</td>
        <td style={td}><span style={{fontSize:10,fontWeight:600,padding:"2px 7px",borderRadius:5,background:meta.bg,color:meta.color,whiteSpace:"nowrap"}}>{label}</span></td>
        <td style={{...td,textAlign:"right",fontWeight:700}}>{done?d.pointsAwarded:"—"}</td>
      </tr>);
    })}</tbody>
  </table></div>);
}

function LogBadge({status}){
  const m=LOGISTICS_STATUS[status]||LOGISTICS_STATUS.PENDENTE;
  return <span style={{fontSize:11,fontWeight:600,padding:"3px 9px",borderRadius:5,background:m.bg,color:m.color,whiteSpace:"nowrap"}}>{m.label}</span>;
}

function LogisticaDashboard({onLogout}){
  const [requests,setRequests]=useState([]);
  const [now,setNow]=useState(new Date());
  const [filter,setFilter]=useState("PENDENTE");
  const [actionModal,setActionModal]=useState(null); // {id, kind}
  const [handledBy,setHandledBy]=useState("Juliana");
  const [fornecedor,setFornecedor]=useState("");
  const [actionNote,setActionNote]=useState("");
  const [saving,setSaving]=useState(false);
  const [busyId,setBusyId]=useState(null);

  useEffect(()=>{const t=setInterval(()=>setNow(new Date()),30000);return()=>clearInterval(t);},[]);
  useEffect(()=>{const u=onSnapshot(logisticsCol(),snap=>{setRequests(snap.docs.map(d=>d.data()).sort((a,b)=>new Date(b.createdAt)-new Date(a.createdAt)));});return()=>u();},[]);

  const counts={
    PENDENTE:requests.filter(r=>r.status==="PENDENTE").length,
    DISTRIBUIDO:requests.filter(r=>r.status==="DISTRIBUIDO").length,
    COMPRA:requests.filter(r=>r.status==="COMPRA").length,
    RESOLVIDO:requests.filter(r=>r.status==="RESOLVIDO"||r.status==="CANCELADO").length,
  };
  const FILTERS=[
    {id:"PENDENTE",label:"Distribuição",count:counts.PENDENTE},
    {id:"DISTRIBUIDO",label:"Decidir compra",count:counts.DISTRIBUIDO},
    {id:"COMPRA",label:"Compra",count:counts.COMPRA},
    {id:"RESOLVIDO",label:"Concluídos",count:counts.RESOLVIDO},
  ];
  const filtered=requests.filter(r=>filter==="RESOLVIDO"?(r.status==="RESOLVIDO"||r.status==="CANCELADO"):r.status===filter);

  // Distribuição é a área principal: as referências pedidas pelas lojas são
  // agrupadas aqui. A distribuição em si acontece fora do app (no PDVnet/ERP) —
  // aqui a Juliana só marca "Distribuição feita" depois de resolver lá. O pedido
  // então vai para "Decidir compra", onde ela escolhe se manda pra compras ou
  // conclui sem comprar. "Solicitar compra" também continua disponível direto
  // da Distribuição, para quando ela já sabe que vai precisar comprar.
  const pendGroups={};
  filtered.forEach(r=>{
    if(filter!=="PENDENTE")return;
    const key=r.reference||"—";
    if(!pendGroups[key])pendGroups[key]={reference:key,items:[]};
    pendGroups[key].items.push(r);
  });
  const pendGroupList=Object.values(pendGroups).sort((a,b)=>b.items.length-a.items.length);

  const openAction=(id,kind)=>{setActionModal({id,kind});setFornecedor("");setActionNote("");};
  const closeAction=()=>setActionModal(null);

  const submitDistribuicaoDireta=async(id)=>{
    if(!handledBy.trim())return;
    setBusyId(id);
    await markLogisticsDistribution(id,{handledBy:handledBy.trim()});
    setBusyId(null);
  };
  const submitCompra=async()=>{
    if(!actionModal||!fornecedor.trim()||!handledBy.trim())return;
    setSaving(true);
    await markLogisticsPurchase(actionModal.id,{fornecedor:fornecedor.trim(),purchaseNote:actionNote,handledBy:handledBy.trim()});
    setSaving(false);closeAction();
  };
  const submitResolver=async(id)=>{
    if(!handledBy.trim())return;
    setBusyId(id);
    await resolveLogistics(id,{handledBy:handledBy.trim()});
    setBusyId(null);
  };
  const submitCancelar=async()=>{
    if(!actionModal||!handledBy.trim())return;
    setSaving(true);
    await cancelLogistics(actionModal.id,{reason:actionNote,handledBy:handledBy.trim()});
    setSaving(false);closeAction();
  };

  const RequestCard=({r})=>(
    <div key={r.id} style={{background:VI.surface,border:`1px solid ${VI.border}`,borderRadius:12,padding:"13px 16px",marginBottom:8}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",gap:10,marginBottom:6}}>
        <div style={{minWidth:0}}>
          <div style={{fontWeight:600,fontSize:14,color:VI.carvao}}>{r.reference}</div>
          <div style={{fontSize:11,color:VI.muted,marginTop:1}}>{r.code} · {r.motivoLabel}</div>
        </div>
        <LogBadge status={r.status}/>
      </div>
      {r.desired&&<div style={{fontSize:12,color:VI.muted,marginBottom:4}}>Pretendido: {r.desired}</div>}
      {r.note&&<div style={{fontSize:12,color:VI.muted,marginBottom:4}}>Obs: {r.note}</div>}
      <div style={{fontSize:11,color:VI.muted,marginBottom:8}}>{r.storeName} · {r.sellerName} · {fmtShort(r.createdAt)} {fmtTime(r.createdAt)}</div>
      {r.status==="DISTRIBUIDO"&&<div style={{fontSize:11,color:VI.muted,marginBottom:8}}>Distribuição feita por {r.handledBy||"—"} em {fmtShort(r.distributedAt)}</div>}
      {r.status==="COMPRA"&&<div style={{fontSize:12,color:VI.carvao,marginBottom:8}}>Fornecedor: <strong>{r.fornecedor}</strong></div>}
      {(r.status==="RESOLVIDO"||r.status==="CANCELADO")&&<div style={{fontSize:11,color:VI.muted,marginBottom:8}}>Tratado por {r.handledBy||"—"} em {fmtShort(r.resolvedAt)}</div>}

      {r.status==="PENDENTE"&&<div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
        <Btn variant="success" style={{display:"flex",alignItems:"center",justifyContent:"center",gap:5}} disabled={!handledBy.trim()||busyId===r.id} onClick={()=>submitDistribuicaoDireta(r.id)}><Icon name="check" size={12} color="#fff"/>{busyId===r.id?"Salvando…":"Distribuição feita"}</Btn>
        <Btn variant="accent" style={{display:"flex",alignItems:"center",justifyContent:"center",gap:5}} disabled={!handledBy.trim()} onClick={()=>openAction(r.id,"comprar")}><Icon name="tag" size={12} color="#fff"/>Solicitar compra</Btn>
      </div>}
      {r.status==="DISTRIBUIDO"&&<div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
        <Btn variant="accent" style={{display:"flex",alignItems:"center",justifyContent:"center",gap:5}} disabled={!handledBy.trim()} onClick={()=>openAction(r.id,"comprar")}><Icon name="tag" size={12} color="#fff"/>Solicitar compra</Btn>
        <Btn variant="success" style={{display:"flex",alignItems:"center",justifyContent:"center",gap:5}} disabled={!handledBy.trim()||busyId===r.id} onClick={()=>submitResolver(r.id)}><Icon name="check" size={12} color="#fff"/>{busyId===r.id?"Salvando…":"Concluir sem compra"}</Btn>
      </div>}
      {r.status==="COMPRA"&&<div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
        <Btn variant="success" style={{display:"flex",alignItems:"center",justifyContent:"center",gap:5}} disabled={!handledBy.trim()||busyId===r.id} onClick={()=>submitResolver(r.id)}><Icon name="check" size={12} color="#fff"/>Concluído</Btn>
        <Btn variant="ghost" style={{color:VI.red,borderColor:`${VI.red}55`}} disabled={!handledBy.trim()} onClick={()=>openAction(r.id,"cancelar")}>Cancelar</Btn>
      </div>}
      {!handledBy.trim()&&r.status!=="RESOLVIDO"&&r.status!=="CANCELADO"&&<div style={{fontSize:11,color:VI.muted,marginTop:6}}>Informe seu nome acima para tratar este pedido.</div>}
    </div>
  );

  return(<AppShell>
    <Topbar title="Logística" sub={<span style={{textTransform:"capitalize"}}>{fmtDate(now)}</span>}
      actions={<Btn variant="ghost" style={{padding:"9px 10px",display:"flex",alignItems:"center"}} onClick={onLogout}><Icon name="logout" size={13} color={VI.muted}/></Btn>}/>

    <div style={{padding:"14px 22px 0"}}>
      <div style={{fontSize:11,color:VI.muted,marginBottom:5,textTransform:"uppercase",letterSpacing:"0.05em"}}>Seu nome (para o histórico)</div>
      <Inp value={handledBy} onChange={e=>setHandledBy(e.target.value)} placeholder="Nome de quem está tratando os pedidos"/>
    </div>

    <div style={{display:"grid",gridTemplateColumns:"repeat(4,1fr)",gap:10,padding:"0 22px 14px"}}>
      {FILTERS.map(f=>(
        <button key={f.id} onClick={()=>setFilter(f.id)}
          style={{background:filter===f.id?`${VI.terra}12`:VI.surface,border:`1px solid ${filter===f.id?VI.terra:VI.border}`,borderRadius:12,padding:"12px 6px",textAlign:"center",cursor:"pointer",fontFamily:"inherit"}}>
          <div style={{fontSize:20,fontWeight:700,color:filter===f.id?VI.terra:VI.carvao,letterSpacing:"-0.02em",lineHeight:1}}>{f.count}</div>
          <div style={{fontSize:9,color:VI.muted,textTransform:"uppercase",marginTop:4}}>{f.label}</div>
        </button>
      ))}
    </div>

    <div style={{padding:"0 22px 60px"}}>
      {filtered.length===0&&<div style={{textAlign:"center",padding:"40px 20px",color:VI.muted}}><Icon name="package" size={30} color={VI.border} sw={1}/><p style={{marginTop:10}}>Nenhum pedido nesta situação.</p></div>}

      {filter==="PENDENTE"?pendGroupList.map(g=>(
        <div key={g.reference} style={{marginBottom:18}}>
          <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:8}}>
            <div style={{fontWeight:700,fontSize:13,color:VI.carvao}}>{g.reference}</div>
            <div style={{fontSize:11,color:VI.muted,background:VI.surfaceAlt,borderRadius:20,padding:"2px 8px"}}>{g.items.length} {g.items.length===1?"pedido":"pedidos"}</div>
          </div>
          {g.items.map(r=><RequestCard key={r.id} r={r}/>)}
        </div>
      )):filtered.map(r=><RequestCard key={r.id} r={r}/>)}
    </div>

    {actionModal?.kind==="comprar"&&<Modal onClose={closeAction}>
      <MIcon name="tag"/>
      <h2 style={{fontSize:17,fontWeight:600,color:VI.carvao,marginBottom:14}}>Enviar para compra</h2>
      <div style={{fontSize:11,color:VI.muted,marginBottom:5,textTransform:"uppercase",letterSpacing:"0.05em"}}>Fornecedor</div>
      <select autoFocus value={fornecedor} onChange={e=>setFornecedor(e.target.value)}
        style={{display:"block",width:"100%",background:VI.cream,border:`1px solid ${VI.border}`,borderRadius:8,padding:"11px 14px",fontSize:14,fontFamily:"inherit",marginBottom:12,cursor:"pointer",color:fornecedor?VI.carvao:VI.muted}}>
        <option value="">Selecione o fornecedor*</option>
        {FORNECEDORES.map(f=><option key={f} value={f}>{f}</option>)}
      </select>
      <Inp value={actionNote} onChange={e=>setActionNote(e.target.value)} placeholder="Observação (opcional)"/>
      <div style={{display:"flex",gap:8,justifyContent:"flex-end"}}><Btn variant="ghost" onClick={closeAction}>Cancelar</Btn><Btn variant="accent" disabled={!fornecedor.trim()||saving} onClick={submitCompra}>{saving?"Salvando…":"Confirmar compra"}</Btn></div>
    </Modal>}

    {actionModal?.kind==="cancelar"&&<Modal onClose={closeAction}>
      <MIcon name="x" color={VI.red} bg={VI.redBg}/>
      <h2 style={{fontSize:17,fontWeight:600,color:VI.carvao,marginBottom:14}}>Cancelar pedido</h2>
      <Inp autoFocus value={actionNote} onChange={e=>setActionNote(e.target.value)} placeholder="Motivo do cancelamento"/>
      <div style={{display:"flex",gap:8,justifyContent:"flex-end"}}><Btn variant="ghost" onClick={closeAction}>Voltar</Btn><Btn variant="danger" disabled={saving} onClick={submitCancelar}>{saving?"Salvando…":"Confirmar cancelamento"}</Btn></div>
    </Modal>}
  </AppShell>);
}

function NewDemandModal({stores,storeId,setStoreId,quickIdx,onPickQuick,title,setTitle,description,setDescription,dueDate,setDueDate,dueTime,setDueTime,assignTo,setAssignTo,saving,onCancel,onCreate}) {
  const selectedStore=stores.find(s=>s.id===storeId);
  const roster=selectedStore?.roster||[];
  return(<Modal onClose={onCancel}>
    <MIcon name="bell"/>
    <h2 style={{fontSize:17,fontWeight:600,color:VI.carvao,marginBottom:5}}>Nova demanda</h2>
    <p style={{color:VI.muted,fontSize:13,marginBottom:16}}>Envie uma tarefa avulsa para a loja — montagem de vitrine, organização de seção, reposição direcionada etc. As 6 tarefas principais (caixa, diária, limpeza e parcial) já são automáticas.</p>

    <div style={{fontSize:11,color:VI.muted,marginBottom:5,textTransform:"uppercase",letterSpacing:"0.05em"}}>Loja</div>
    <select value={storeId} onChange={e=>{setStoreId(e.target.value);setAssignTo("");}}
      style={{display:"block",width:"100%",background:VI.cream,border:`1px solid ${VI.border}`,borderRadius:8,padding:"11px 14px",fontSize:14,fontFamily:"inherit",marginBottom:14,cursor:"pointer",color:storeId?VI.carvao:VI.muted}}>
      <option value="">Selecione a loja</option>
      {stores.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}
    </select>

    <div style={{fontSize:11,color:VI.muted,marginBottom:5,textTransform:"uppercase",letterSpacing:"0.05em"}}>Designar a (opcional)</div>
    <select value={assignTo} onChange={e=>setAssignTo(e.target.value)} disabled={!storeId}
      style={{display:"block",width:"100%",background:VI.cream,border:`1px solid ${VI.border}`,borderRadius:8,padding:"11px 14px",fontSize:14,fontFamily:"inherit",marginBottom:14,cursor:storeId?"pointer":"not-allowed",color:assignTo?VI.carvao:VI.muted}}>
      <option value="">Aberta à equipe da loja</option>
      {roster.map(m=><option key={m.id} value={m.name}>{m.name}</option>)}
    </select>
    {storeId&&roster.length===0&&<p style={{color:VI.muted,fontSize:12,marginTop:-8,marginBottom:14}}>Esta loja ainda não tem equipe cadastrada.</p>}

    <div style={{fontSize:11,color:VI.muted,marginBottom:7,textTransform:"uppercase",letterSpacing:"0.05em"}}>Tipo rápido</div>
    <div style={{display:"flex",flexWrap:"wrap",gap:7,marginBottom:14}}>
      {QUICK_TASKS.map((q,i)=>(
        <button key={q.title} onClick={()=>onPickQuick(i)}
          style={{background:quickIdx===i?`${VI.terra}18`:"transparent",border:`1px solid ${quickIdx===i?VI.terra:VI.border}`,borderRadius:20,padding:"6px 12px",color:quickIdx===i?VI.terra:VI.muted,fontSize:12,cursor:"pointer",fontFamily:"inherit"}}>
          {q.title}
        </button>
      ))}
    </div>

    <Inp placeholder="Título da tarefa" value={title} onChange={e=>setTitle(e.target.value)}/>
    <Inp placeholder="Descrição (opcional)" value={description} onChange={e=>setDescription(e.target.value)}/>

    <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:6}}>
      <div><div style={{fontSize:11,color:VI.muted,marginBottom:5,textTransform:"uppercase",letterSpacing:"0.05em"}}>Prazo — data</div>
        <input type="date" value={dueDate} onChange={e=>setDueDate(e.target.value)} style={{width:"100%",background:VI.cream,border:`1px solid ${VI.border}`,borderRadius:7,padding:"10px 12px",color:VI.carvao,fontSize:13,fontFamily:"inherit",outline:"none",boxSizing:"border-box"}}/></div>
      <div><div style={{fontSize:11,color:VI.muted,marginBottom:5,textTransform:"uppercase",letterSpacing:"0.05em"}}>Prazo — hora</div>
        <input type="time" value={dueTime} onChange={e=>setDueTime(e.target.value)} style={{width:"100%",background:VI.cream,border:`1px solid ${VI.border}`,borderRadius:7,padding:"10px 12px",color:VI.carvao,fontSize:13,fontFamily:"inherit",outline:"none",boxSizing:"border-box"}}/></div>
    </div>

    <div style={{display:"flex",gap:8,justifyContent:"flex-end",marginTop:16}}>
      <Btn variant="ghost" onClick={onCancel}>Cancelar</Btn>
      <Btn variant="accent" disabled={!storeId||!title.trim()||!dueDate||!dueTime||saving} onClick={onCreate}>{saving?"Enviando…":"Enviar demanda"}</Btn>
    </div>
  </Modal>);
}

function exportPDF(storeName,queue,services,startedAt,demands=[]){
  const nS=services.filter(s=>!s.isSale);
  const tDone=demands.filter(d=>d.status==="CONCLUIDA_NO_PRAZO"||d.status==="CONCLUIDA_ATRASADA");
  const tPend=demands.filter(d=>d.status==="PENDENTE").length;
  const tLate=demands.filter(d=>d.status==="ATRASADA"||d.status==="ESCALADA").length;
  const tPoints=tDone.reduce((a,d)=>a+(d.pointsAwarded||0),0);
  const pointsByPerson={};
  tDone.forEach(d=>{if(!d.completedBy)return;if(!pointsByPerson[d.completedBy])pointsByPerson[d.completedBy]={name:d.completedBy,tasks:0,points:0};pointsByPerson[d.completedBy].tasks++;pointsByPerson[d.completedBy].points+=d.pointsAwarded||0;});
  const sortedTaskPoints=Object.values(pointsByPerson).sort((a,b)=>b.points-a.points);
  const tV=services.length,tSa=services.filter(s=>s.isSale).length;
  const cr=tV>0?Math.round((tSa/tV)*100):0;
  const dur=services.filter(s=>s.startTime&&s.endTime).map(s=>new Date(s.endTime)-new Date(s.startTime));
  const aD=dur.length?Math.round(dur.reduce((a,b)=>a+b,0)/dur.length/60000):0;
  const hC={};for(let h=8;h<=21;h++)hC[h]=0;
  services.forEach(s=>{const h=new Date(s.startTime).getHours();if(h>=8&&h<=21)hC[h]=(hC[h]||0)+1;});
  const hD=Object.entries(hC).sort((a,b)=>parseInt(a)-parseInt(b));
  const mH=Math.max(...hD.map(([,c])=>c),1);
  const pk=hD.slice().sort((a,b)=>b[1]-a[1])[0];
  const rC={};nS.forEach(s=>{rC[s.outcomeLabel]=(rC[s.outcomeLabel]||0)+1;});
  const sR=Object.entries(rC).sort((a,b)=>b[1]-a[1]);const mR=sR[0]?.[1]||1;
  const st=queue.map(p=>{
    const ps=services.filter(s=>s.salespersonId===p.id);
    const pS=ps.filter(s=>s.isSale).length,pC=ps.length?Math.round((pS/ps.length)*100):0;
    const en=p.exitTime?new Date(p.exitTime):new Date();
    const tM=en-new Date(p.entryTime);
    const bM=p.breaks.reduce((a,b)=>{const bE=b.end?new Date(b.end):new Date();return a+(bE-new Date(b.start));},0);
    const wm=Math.round((tM-bM)/60000);
    const wS=Math.floor(wm/60)>0?`${Math.floor(wm/60)}h ${wm%60}m`:`${wm}m`;
    const bm=Math.round(bM/60000);
    const bS=bm>0?(Math.floor(bm/60)>0?`${Math.floor(bm/60)}h ${bm%60}m`:`${bm}m`):"—";
    return{...p,ps,pS,pC,wS,bS};
  }).sort((a,b)=>b.pS-a.pS);
  const best=st.find(p=>p.pS>0),mSS=Math.max(...st.map(p=>p.pS),0);
  const gT=new Date().toLocaleTimeString("pt-BR",{hour:"2-digit",minute:"2-digit"});
  const ref=startedAt?new Date(startedAt):new Date();
  const gD=ref.toLocaleDateString("pt-BR",{day:"numeric",month:"long",year:"numeric"});
  const wD=cap(ref.toLocaleDateString("pt-BR",{weekday:"long"}));

  const cc=p=>(p>=60?"#2D7A4F":p>=40?"#A07820":"#B83232");
  const bar=(v,max,bg)=>`<div style="height:100%;width:${Math.round((v/max)*100)}%;background:${bg};border-radius:99px"></div>`;

  const html=`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8">
<title>Relatório — ${storeName}</title>
<style>
@import url('https://fonts.googleapis.com/css2?family=DM+Sans:opsz,wght@9..40,400;9..40,500;9..40,600;9..40,700&display=swap');
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'DM Sans',sans-serif;color:#2C2020;font-size:13px;line-height:1.5;background:#fff}
.pg{max-width:860px;margin:0 auto;padding:48px}
.rh{display:flex;justify-content:space-between;align-items:flex-end;padding-bottom:18px;border-bottom:2px solid #F2B5C0;margin-bottom:28px}
.brand{font-family:Georgia,serif;font-size:12px;font-weight:300;color:#B5706A;letter-spacing:.12em;text-transform:uppercase;margin-bottom:3px}
.rh h1{font-size:21px;font-weight:600;letter-spacing:-.01em}
.meta{text-align:right;color:#9E7E78;font-size:12px;line-height:1.8}
.meta strong{color:#2C2020;font-size:14px;display:block;font-weight:600}
.sec{margin-bottom:26px}
.sec-t{font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.1em;color:#9E7E78;margin-bottom:11px;padding-bottom:6px;border-bottom:1px solid #EDD9D3}
.k4{display:grid;grid-template-columns:repeat(4,1fr);gap:11px}
.k2{display:grid;grid-template-columns:repeat(2,1fr);gap:11px;margin-top:11px}
.kp{border:1px solid #EDD9D3;border-radius:10px;padding:14px;background:#FDF0EC;text-align:center}
.kp.gr{background:#E8F5EE;border-color:#2D7A4F44}
.kp.dk{background:#2C2020;border-color:#2C2020}
.kp.am{background:#FDF6E3;border-color:#C9A84C44}
.kn{font-size:26px;font-weight:700;color:#2C2020;letter-spacing:-.03em;line-height:1}
.kp.gr .kn{color:#2D7A4F}.kp.dk .kn{color:#F5EDE8}
.kl{font-size:10px;color:#9E7E78;margin-top:4px;font-weight:600;text-transform:uppercase;letter-spacing:.05em}
.ks{font-size:11px;color:#9E7E78;margin-top:2px}
table{width:100%;border-collapse:collapse}
thead th{font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.08em;color:#9E7E78;padding:7px 9px;text-align:left;border-bottom:1px solid #EDD9D3}
tbody td{padding:8px 9px;border-bottom:1px solid #F5EDE8;vertical-align:middle}
tbody tr:last-child td{border-bottom:none}
.tn{font-weight:500;color:#2C2020}.tg{color:#2D7A4F;font-weight:600}.td{color:#9E7E78;font-size:11px}.tc{text-align:center}
.bar-wrap{display:flex;align-items:center;gap:6px}
.bar-track{flex:1;height:5px;background:#EDD9D3;border-radius:99px;overflow:hidden;min-width:50px}
.bar-lbl{font-size:11px;font-weight:700;width:30px;text-align:right}
.rb{display:flex;align-items:center;gap:9px;margin-bottom:7px}
.rn{flex:0 0 155px;font-size:12px;color:#2C2020}
.rt{flex:1;height:7px;background:#EDD9D3;border-radius:99px;overflow:hidden}
.rf{height:100%;background:#B5706A;border-radius:99px}
.rq{flex:0 0 22px;font-weight:700;font-size:12px;text-align:right}
.rp{flex:0 0 34px;font-size:11px;color:#9E7E78;text-align:right}
.hcont{display:flex;align-items:flex-end;gap:4px;height:76px;margin-bottom:5px}
.hcol{display:flex;flex-direction:column;align-items:center;gap:2px;flex:1}
.hbar{width:100%;border-radius:2px 2px 0 0;min-height:2px}
.hl{font-size:8px;color:#9E7E78}
.hv{font-size:8px;font-weight:700;color:#9E7E78}
.hi{display:flex;gap:10px;align-items:center;padding:6px 0;border-bottom:1px solid #F5EDE8;font-size:12px}
.hi:last-child{border-bottom:none}
.ht{color:#9E7E78;flex:0 0 40px}.hname{flex:1;font-weight:500}.hout{flex:0 0 150px;text-align:right;font-size:11px;font-weight:500}
.badge{display:inline-block;padding:1px 7px;border-radius:20px;font-size:9px;font-weight:700;background:#FDF6E3;color:#A07820;border:1px solid #C9A84C44}
.ft{margin-top:36px;padding-top:12px;border-top:1px solid #EDD9D3;display:flex;justify-content:space-between;color:#9E7E78;font-size:11px}
.nb{page-break-inside:avoid}
@media print{.pg{padding:28px};body{-webkit-print-color-adjust:exact;print-color-adjust:exact}}
</style></head><body><div class="pg">

<div class="rh">
  <div><div class="brand">Via Íntima</div><h1>Relatório de Atendimentos</h1></div>
  <div class="meta"><strong>${gD}</strong>${wD}<br>${storeName} · ${gT}</div>
</div>

<div class="sec nb"><div class="sec-t">Resumo Executivo</div>
<div class="k4">
  <div class="kp"><div class="kn">${tV}</div><div class="kl">Atendimentos</div></div>
  <div class="kp gr"><div class="kn">${tSa}</div><div class="kl">Vendas</div><div class="ks">${nS.length} sem conversão</div></div>
  <div class="kp dk"><div class="kn" style="color:${cr>=60?"#86efac":cr>=40?"#fde68a":"#fca5a5"}">${cr}%</div><div class="kl" style="color:#9E7E78">Conversão</div><div class="ks">${cr>=60?"Meta atingida":cr>=40?"Próximo da meta":"Abaixo da meta"}</div></div>
  <div class="kp"><div class="kn">${aD>0?aD+"'":"—"}</div><div class="kl">Tempo Médio</div></div>
</div>
${(pk&&pk[1]>0)||best?`<div class="k2">
  ${pk&&pk[1]>0?`<div class="kp am"><div class="kl" style="text-align:left">Horário de Pico</div><div style="font-size:15px;font-weight:700;margin-top:5px">${pk[0]}h – ${parseInt(pk[0])+1}h</div><div class="ks">${pk[1]} atendimento${pk[1]>1?"s":""}</div></div>`:"<div></div>"}
  ${best?`<div class="kp am"><div class="kl" style="text-align:left">Destaque do Dia <span class="badge">★</span></div><div style="font-size:15px;font-weight:700;margin-top:5px">${best.name}</div><div class="ks">${best.pS} venda${best.pS!==1?"s":""} · ${best.pC}%</div></div>`:"<div></div>"}
</div>`:""}
</div>

<div class="sec nb"><div class="sec-t">Performance por Funcionária</div>
<table><thead><tr><th>Funcionária</th><th>Entrada</th><th>Saída</th><th>Expediente</th><th>Pausas</th><th class="tc">Atend.</th><th class="tc">Vendas</th><th>Conversão</th></tr></thead>
<tbody>${st.map(p=>`<tr>
  <td class="tn">${p.name}${p.pS===mSS&&mSS>0?" <span class='badge'>★</span>":""}</td>
  <td class="td">${fmtTime(p.entryTime)}</td><td class="td">${p.exitTime?fmtTime(p.exitTime):"—"}</td>
  <td class="td">${p.wS}</td><td class="td">${p.bS}</td>
  <td class="tc" style="font-weight:600">${p.sells===false?"—":p.ps.length}</td><td class="tc tg">${p.sells===false?"—":p.pS}</td>
  <td>${p.sells===false?`<span class="td">só ponto</span>`:`<div class="bar-wrap"><div class="bar-track">${bar(p.pC,100,cc(p.pC))}</div><span class="bar-lbl" style="color:${cc(p.pC)}">${p.pC}%</span></div>`}</td>
</tr>`).join("")}</tbody></table></div>

${demands.length>0?`<div class="sec nb"><div class="sec-t">Tarefas do Dia</div>
<div class="k4">
  <div class="kp gr"><div class="kn">${tDone.length}</div><div class="kl">Concluídas</div></div>
  <div class="kp"><div class="kn">${tPend}</div><div class="kl">Pendentes</div></div>
  <div class="kp" style="${tLate?'background:#FBEAEA;border-color:#B8323244':''}"><div class="kn" style="${tLate?'color:#B83232':''}">${tLate}</div><div class="kl">Atrasadas</div></div>
  <div class="kp am"><div class="kn">${tPoints}</div><div class="kl">Pontos</div></div>
</div>
${sortedTaskPoints.length>0?`<table style="margin-top:14px"><thead><tr><th>Funcionária</th><th class="tc">Tarefas</th><th class="tc">Pontos</th></tr></thead>
<tbody>${sortedTaskPoints.map(p=>`<tr><td class="tn">${p.name}</td><td class="tc">${p.tasks}</td><td class="tc tg">${p.points}</td></tr>`).join("")}</tbody></table>`:""}
</div>`:""}

${services.length>0?`<div class="sec nb"><div class="sec-t">Movimento por Hora</div>
<div class="hcont">${hD.map(([h,c])=>{const ip=parseInt(h)===parseInt(pk?.[0])&&c>0;const bh=mH>0?Math.max((c/mH)*64,c>0?3:0):0;return`<div class="hcol"><div class="hv" style="opacity:${c>0?1:0}">${c>0?c:""}</div><div style="flex:1;display:flex;align-items:flex-end;width:100%"><div class="hbar" style="height:${bh}px;background:${ip?"#B5706A":c>0?"#F2B5C0":"#EDD9D3"}"></div></div><div class="hl" style="color:${ip?"#B5706A":"#9E7E78"}">${h}h</div></div>`;}).join("")}</div>
</div>`:""}

<div class="sec nb"><div class="sec-t">Motivos de Não Venda</div>
${sR.length===0?'<p style="color:#9E7E78;font-size:13px">Todos os atendimentos resultaram em venda.</p>'
:sR.map(([l,c])=>`<div class="rb"><div class="rn">${l}</div><div class="rt"><div class="rf" style="width:${Math.round((c/mR)*100)}%"></div></div><div class="rq">${c}</div><div class="rp">${nS.length?Math.round((c/nS.length)*100):0}%</div></div>`).join("")}
</div>

<div class="sec"><div class="sec-t">Histórico — ${services.length} registro${services.length!==1?"s":""}</div>
${services.length===0?'<p style="color:#9E7E78">Nenhum atendimento.</p>'
:services.map(s=>`<div class="hi"><span class="ht">${fmtTime(s.startTime)}</span><span class="hname">${s.salespersonName}</span><span class="hout" style="color:${s.isSale?"#2D7A4F":"#B83232"}">${s.outcomeLabel}</span></div>`).join("")}
</div>

<div class="ft"><span>Via Íntima · ${storeName} · ${gD}</span><span>Sistema de Atendimento · ${gT}</span></div>
</div></body></html>`;

  const w=window.open("","_blank");
  if(w){w.document.write(html);w.document.close();setTimeout(()=>w.print(),800);}
}


// ── Exportação em lote da folha de ponto: 1 PDF por vendedora, num único ZIP ──
// jsPDF e JSZip são carregados do cdnjs só quando o botão é usado.
const _loadScript=src=>new Promise((res,rej)=>{
  if(document.querySelector(`script[src="${src}"]`))return res();
  const el=document.createElement("script");el.src=src;el.onload=res;el.onerror=()=>rej(new Error("Falha ao carregar "+src));document.head.appendChild(el);
});
function pontoDaysFor(dayList,name,from,to){
  const days=[];
  dayList.forEach(day=>{
    if(!day.startedAt)return;
    const dd=new Date(day.startedAt);if(dd<from||dd>to)return;
    const p=(day.queue||[]).find(q=>q.name===name);
    if(!p||!p.entryTime)return;
    const en=p.exitTime?new Date(p.exitTime):new Date();
    const tM=en-new Date(p.entryTime);
    const bM=(p.breaks||[]).reduce((a,b)=>{const bE=b.end?new Date(b.end):new Date();return a+(bE-new Date(b.start));},0);
    days.push({date:day.startedAt,entryTime:p.entryTime,exitTime:p.exitTime,breaks:p.breaks||[],workedMin:Math.round(Math.max(0,tM-bM)/60000)});
  });
  days.sort((a,b)=>new Date(a.date)-new Date(b.date));
  return days;
}
function buildPontoPdf(jsPDF,storeName,personName,from,to,days){
  const doc=new jsPDF({unit:"mm",format:"a4"});
  const W=210,M=16,fD=d=>d.toLocaleDateString("pt-BR");
  const wH=m=>Math.floor(m/60)>0?`${Math.floor(m/60)}h ${String(m%60).padStart(2,"0")}m`:`${m}m`;
  const total=days.reduce((a,d)=>a+d.workedMin,0);
  const head=()=>{
    doc.setTextColor(181,112,106);doc.setFont("helvetica","normal");doc.setFontSize(10);doc.text("VIA ÍNTIMA",M,18);
    doc.setTextColor(44,32,32);doc.setFont("helvetica","bold");doc.setFontSize(17);doc.text("Folha de Ponto",M,26);
    doc.setFontSize(12);doc.text(personName,W-M,18,{align:"right"});
    doc.setFont("helvetica","normal");doc.setFontSize(9);doc.setTextColor(158,126,120);
    doc.text(storeName,W-M,23,{align:"right"});doc.text(`${fD(from)} a ${fD(to)}`,W-M,28,{align:"right"});
    doc.setDrawColor(242,181,192);doc.setLineWidth(0.6);doc.line(M,31,W-M,31);
  };
  const cols=[["Data",M],["Entrada",M+52],["Pausas",M+78],["Saída",M+130],["Horas",W-M]];
  const thead=y=>{
    doc.setFont("helvetica","bold");doc.setFontSize(8);doc.setTextColor(158,126,120);
    cols.forEach(([t,x],i)=>doc.text(t.toUpperCase(),x,y,{align:i===4?"right":"left"}));
    doc.setDrawColor(237,217,211);doc.setLineWidth(0.2);doc.line(M,y+2,W-M,y+2);
  };
  head();
  // resumo
  doc.setTextColor(44,32,32);doc.setFont("helvetica","bold");doc.setFontSize(11);
  doc.text(`${days.length} dia${days.length!==1?"s":""} registrado${days.length!==1?"s":""}`,M,41);
  doc.text(`Total: ${wH(total)}`,W-M,41,{align:"right"});
  let y=52;thead(y);y+=8;
  doc.setFont("helvetica","normal");doc.setFontSize(9);
  if(days.length===0){doc.setTextColor(158,126,120);doc.text("Nenhum registro de ponto no período.",M,y);}
  days.forEach(d=>{
    if(y>270){doc.addPage();head();y=44;thead(y);y+=8;doc.setFont("helvetica","normal");doc.setFontSize(9);}
    const wd=new Date(d.date).toLocaleDateString("pt-BR",{weekday:"short"}).replace(".","");
    const pausas=d.breaks.length===0?"—":d.breaks.map(b=>`${fmtTime(b.start)}-${b.end?fmtTime(b.end):"..."}`).join("  ");
    const incompleto=!d.exitTime||d.breaks.some(b=>!b.end);
    doc.setTextColor(44,32,32);doc.text(`${fD(new Date(d.date))} (${wd})`,M,y);
    doc.text(fmtTime(d.entryTime),M+52,y);
    doc.text(pausas,M+78,y);
    doc.text(d.exitTime?fmtTime(d.exitTime):"—",M+130,y);
    doc.setFont("helvetica","bold");doc.setTextColor(45,122,79);doc.text(wH(d.workedMin),W-M,y,{align:"right"});
    doc.setFont("helvetica","normal");
    if(incompleto){doc.setTextColor(184,50,50);doc.setFontSize(7);doc.text("marcação incompleta",M,y+3.5);doc.setFontSize(9);}
    doc.setDrawColor(245,237,232);doc.line(M,y+(incompleto?5:2.5),W-M,y+(incompleto?5:2.5));
    y+=incompleto?9:7;
  });
  if(y>250){doc.addPage();head();y=44;}
  y=Math.max(y+24,240);
  doc.setDrawColor(44,32,32);doc.setLineWidth(0.3);
  doc.line(M,y,M+78,y);doc.line(W-M-78,y,W-M,y);
  doc.setTextColor(158,126,120);doc.setFontSize(8);
  doc.text(personName,M+39,y+4,{align:"center"});doc.text("Supervisão / Administração",W-M-39,y+4,{align:"center"});
  const n=doc.getNumberOfPages();
  for(let i=1;i<=n;i++){doc.setPage(i);doc.setFontSize(7);doc.setTextColor(158,126,120);
    doc.text(`Via Íntima · ${storeName} · ${fD(from)} a ${fD(to)} · gerado em ${new Date().toLocaleString("pt-BR")} · pág. ${i}/${n}`,M,290);}
  return doc;
}
async function exportAllPontoZip({stores,allHist,sessions,fromStr,toStr,onProgress}){
  await _loadScript("https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js");
  await _loadScript("https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js");
  const {jsPDF}=window.jspdf;
  const from=new Date(fromStr+"T00:00:00"),to=new Date(toStr+"T23:59:59");
  const safe=t=>String(t).normalize("NFD").replace(/[̀-ͯ]/g,"").replace(/[^A-Za-z0-9 _-]+/g,"").trim();
  const zip=new window.JSZip();
  let count=0;
  for(const st of stores){
    const dayList=[...(allHist[st.id]||[])];
    const cur=sessions[st.id];
    if(cur?.startedAt)dayList.push({...cur,id:"current"});
    for(const m of (st.roster||[])){
      const days=pontoDaysFor(dayList,m.name,from,to);
      if(days.length===0)continue; // sem registro no período: não gera PDF vazio
      const doc=buildPontoPdf(jsPDF,st.name,m.name,from,to,days);
      zip.file(`Ponto - ${safe(st.name)} - ${safe(m.name)} - ${fromStr} a ${toStr}.pdf`,doc.output("arraybuffer"));
      count++;onProgress&&onProgress(count);
    }
  }
  if(count===0)return 0;
  const blob=await zip.generateAsync({type:"blob"});
  const a=document.createElement("a");a.href=URL.createObjectURL(blob);a.download=`Folhas de ponto - ${fromStr} a ${toStr}.zip`;
  document.body.appendChild(a);a.click();setTimeout(()=>{URL.revokeObjectURL(a.href);a.remove();},800);
  return count;
}

function exportPontoPDF(storeName,personName,from,to,days,totalWorkedMin){
  const gT=new Date().toLocaleTimeString("pt-BR",{hour:"2-digit",minute:"2-digit"});
  const fD=d=>d.toLocaleDateString("pt-BR",{day:"2-digit",month:"2-digit",year:"numeric"});
  const wH=(m)=>Math.floor(m/60)>0?`${Math.floor(m/60)}h ${m%60}m`:`${m}m`;
  const html=`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8">
<title>Folha de Ponto — ${personName}</title>
<style>
@import url('https://fonts.googleapis.com/css2?family=DM+Sans:opsz,wght@9..40,400;9..40,500;9..40,600;9..40,700&display=swap');
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'DM Sans',sans-serif;color:#2C2020;font-size:13px;line-height:1.5;background:#fff}
.pg{max-width:860px;margin:0 auto;padding:48px}
.rh{display:flex;justify-content:space-between;align-items:flex-end;padding-bottom:18px;border-bottom:2px solid #F2B5C0;margin-bottom:28px}
.brand{font-family:Georgia,serif;font-size:12px;font-weight:300;color:#B5706A;letter-spacing:.12em;text-transform:uppercase;margin-bottom:3px}
.rh h1{font-size:21px;font-weight:600;letter-spacing:-.01em}
.meta{text-align:right;color:#9E7E78;font-size:12px;line-height:1.8}
.meta strong{color:#2C2020;font-size:14px;display:block;font-weight:600}
.sec{margin-bottom:26px}
.sec-t{font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.1em;color:#9E7E78;margin-bottom:11px;padding-bottom:6px;border-bottom:1px solid #EDD9D3}
.k2{display:grid;grid-template-columns:repeat(2,1fr);gap:11px}
.kp{border:1px solid #EDD9D3;border-radius:10px;padding:14px;background:#FDF0EC;text-align:center}
.kn{font-size:26px;font-weight:700;color:#2C2020;letter-spacing:-.03em;line-height:1}
.kl{font-size:10px;color:#9E7E78;margin-top:4px;font-weight:600;text-transform:uppercase;letter-spacing:.05em}
table{width:100%;border-collapse:collapse}
thead th{font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.08em;color:#9E7E78;padding:7px 9px;text-align:left;border-bottom:1px solid #EDD9D3}
tbody td{padding:8px 9px;border-bottom:1px solid #F5EDE8;vertical-align:middle}
tbody tr:last-child td{border-bottom:none}
.tn{font-weight:500;color:#2C2020;text-transform:capitalize}.tg{color:#2D7A4F;font-weight:600}.td{color:#9E7E78;font-size:11px}.tc{text-align:center}
.ft{margin-top:36px;padding-top:12px;border-top:1px solid #EDD9D3;display:flex;justify-content:space-between;color:#9E7E78;font-size:11px}
.sign{margin-top:56px;display:flex;justify-content:space-between;gap:40px}
.sign div{flex:1;border-top:1px solid #2C2020;padding-top:6px;text-align:center;font-size:11px;color:#9E7E78}
@media print{.pg{padding:28px};body{-webkit-print-color-adjust:exact;print-color-adjust:exact}}
</style></head><body><div class="pg">

<div class="rh">
  <div><div class="brand">Via Íntima</div><h1>Folha de Ponto</h1></div>
  <div class="meta"><strong>${personName}</strong>${storeName}<br>${fD(from)} – ${fD(to)}</div>
</div>

<div class="sec nb"><div class="sec-t">Resumo do Período</div>
<div class="k2">
  <div class="kp"><div class="kn">${days.length}</div><div class="kl">Dias registrados</div></div>
  <div class="kp"><div class="kn">${wH(totalWorkedMin)}</div><div class="kl">Total de horas</div></div>
</div>
</div>

<div class="sec"><div class="sec-t">Registros diários</div>
<table><thead><tr><th>Data</th><th>Entrada</th><th>Pausas</th><th>Saída</th><th class="tc">Horas</th></tr></thead>
<tbody>${days.length===0?'<tr><td colspan="5" style="color:#9E7E78;padding:14px 9px">Nenhum registro no período.</td></tr>':days.slice().sort((a,b)=>new Date(a.date)-new Date(b.date)).map(d=>`<tr>
  <td class="tn">${fmtShort(d.date)}</td>
  <td class="td">${fmtTime(d.entryTime)}</td>
  <td class="td">${d.breaks.length===0?"—":d.breaks.map(b=>`${fmtTime(b.start)}–${b.end?fmtTime(b.end):"…"}`).join(", ")}</td>
  <td class="td">${d.exitTime?fmtTime(d.exitTime):"—"}</td>
  <td class="tc tg">${wH(d.workedMin)}</td>
</tr>`).join("")}</tbody></table>
</div>

<div class="sign">
  <div>${personName}</div>
  <div>Supervisão / Administração</div>
</div>

<div class="ft"><span>Via Íntima · ${storeName} · ${fD(from)} – ${fD(to)}</span><span>Folha de Ponto · gerado às ${gT}</span></div>
</div></body></html>`;

  const w=window.open("","_blank");
  if(w){w.document.write(html);w.document.close();setTimeout(()=>w.print(),800);}
}
