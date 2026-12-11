import assert from 'node:assert/strict';
import test, {beforeEach} from 'node:test';
import {registerHooks} from 'node:module';
const resolver='data:text/javascript,'+encodeURIComponent('export async function getInstancesForRequest(){ return {instances:globalThis.campaignInstances}; }');
registerHooks({resolve(specifier,context,next){
  if(specifier==='@/lib/whatsapp/instance-resolver')return {url:resolver,shortCircuit:true};
  return next(specifier==='next/server'?'next/server.js':specifier,context);
}});
let clients,conversations,queries,clientWhere,dispatchQueries;
globalThis.prisma={
  $executeRawUnsafe:async()=>0,
  $queryRaw:async query=>{
    if(query.text.includes('dispatchMetadata')){
      dispatchQueries.push(query);
      return query.values.map(conversationId=>({id:'dispatch-msg',conversationId,fromMe:true,timestamp:new Date(),status:'delivered',respondedByName:'Teste',dispatchMetadata:{version:1,unit:conversationId.slice(5),batchId:'12345678-1234-1234-1234-123456789abc',source:'inbox_bulk',campaignName:'Botox'}}));
    }
    return [];
  },
  client:{findMany:async({where})=>{queries++;clientWhere=where;return clients.filter(c=>where.unit.in.includes(c.unit));}},
  whatsAppConversation:{findMany:async()=>conversations},
};
const {GET}=await import('../src/app/api/whatsapp/conversations/route.ts');
const {NextRequest}=await import('next/server.js');
const phone='5511999991234';
beforeEach(()=>{
  queries=0;clientWhere=null;dispatchQueries=[];
  globalThis.campaignInstances=['SBC','Osasco'].map(unit=>({id:unit,unit,canReply:true}));
  clients=['SBC','Osasco'].map((unit,i)=>({phone,unit,originUnit:unit,campaignName:['Glúteo Perfeito','Harmonização de Mamas'][i],campaignId:null,fbclid:null,updatedAt:new Date(2026,8,8,i)}));
  conversations=globalThis.campaignInstances.map(instance=>({id:'chat-'+instance.id,instanceId:instance.id,status:'open',followUps:[],contact:{id:'contact',phone,unit:'Osasco'},lastMessageAt:new Date().toISOString()}));
});
const load=async(query='')=>{
  const res=await GET(new NextRequest('http://localhost/api/whatsapp/conversations'+query,{headers:{'x-user-id':'synthetic','x-user-role':'ADMINISTRADOR','x-user-unit':'SBC'}}));
  assert.equal(res.status,200);return res.json();
};
test('Inbox retorna três tags independentes para o mesmo telefone em uma única consulta',async()=>{
  const data=await load('?unit=SBC');
  assert.deepEqual(data.conversations.map(c=>c.campaignName),['Glúteo Perfeito','Harmonização de Mamas']);
  assert.equal(queries,1);assert.deepEqual(clientWhere.unit.in,['SBC','Osasco']);
});
test('mostra as etiquetas de Natal em SBC sem trocar os nomes das campanhas',async()=>{
  for(const [name,tag] of [['ULTRAFORMER DE NATAL','Ultraformer MPT'],['PACOTÃO DE NATAL','Pacotão de Natal']]) {
    clients=clients.map(c=>({...c,campaignName:name}));
    queries=0;
    const [sbc,osasco]=(await load('?unit=SBC')).conversations;
    assert.deepEqual([sbc.campaignName,sbc.campaignTag],[name,tag]);
    assert.deepEqual([osasco.campaignName,osasco.campaignTag],[name,null]);
    assert.equal(queries,1);
  }
});
test('sem cadastro da unidade, não herda campanha da outra',async()=>{
  clients=clients.filter(c=>c.unit==='Osasco');conversations=conversations.filter(c=>c.instanceId==='SBC');
  const data=await load();assert.equal(data.conversations[0].campaignName,null);assert.equal(queries,1);
});
test('telefone com mesmo sufixo mas DDD distinto não recebe tag alheia',async()=>{
  clients=[{...clients[0],phone:'5513999991234'}];conversations=[conversations[0]];
  assert.equal((await load()).conversations[0].campaignName,null);
});
test('caixa compartilhada usa unidade selecionada, sem seleção arbitrária global',async()=>{
  globalThis.campaignInstances=[{id:'shared',unit:'Todas'}];
  conversations=[{...conversations[0],instanceId:'shared'}];
  assert.equal((await load('?unit=Osasco')).conversations[0].campaignName,'Harmonização de Mamas');
  conversations[0].contact.unit=null;
  queries=0;assert.equal((await load()).conversations[0].campaignName,null);assert.equal(queries,0);
});
test('selo tem uma única leitura agrupada para as conversas reais das duas unidades',async()=>{
  const data=await load('?unit=Osasco');
  assert.equal(dispatchQueries.length,1);
  assert.deepEqual(dispatchQueries[0].values,['chat-SBC','chat-Osasco']);
  for(const unit of ['Osasco','SBC']) {
    assert.equal(data.conversations.find(c=>c.instanceId===unit).lastDispatch.metadata.unit,unit);
  }
});
test('caixa compartilhada sem unidade real não acrescenta consulta nem confia no filtro',async()=>{
  globalThis.campaignInstances=[{id:'shared',unit:'Todas',canReply:true}];
  conversations=[{...conversations[0],id:'chat-shared',instanceId:'shared',contact:{...conversations[0].contact,unit:null}}];
  assert.equal((await load('?unit=Osasco')).conversations[0].lastDispatch,null);
  assert.equal(dispatchQueries.length,0);
});
