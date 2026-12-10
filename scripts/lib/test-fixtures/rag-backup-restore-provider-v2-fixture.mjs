const ok={status:{error_code:'Success'}};
export function restoreProviderFixture(provider){
 const state={events:[],rows:new Map(),exists:false,schema:null,mappings:null,closed:0,blocked:false,mode:null,index:null,loaded:false,name:null,composableTemplates:[],legacyTemplates:{}};
 const event=type=>{state.events.push({type,mutation:true});};
 state.client=provider==='milvus'?{
  async hasCollection(){return {...ok,value:state.exists};},
  async createCollection(input){event('create');state.exists=true;state.name=input.collection_name;state.schema=structuredClone(input);if(state.mode==='lost-create')throw new Error('PRIVATE_PASSWORD: lost ACK');return {error_code:'Success'};},
  async describeCollection(){const native={name:state.name,description:state.schema.description,enable_dynamic_field:false,fields:state.schema.fields.map(f=>({name:f.name,data_type:({21:'VarChar',5:'Int64',101:'FloatVector'})[f.data_type],is_primary_key:f.is_primary_key??false,autoID:false,nullable:f.nullable??false,type_params:['max_length','dim'].filter(k=>f[k]!==undefined).map(k=>({key:k,value:String(f[k])}))}))};return {...ok,collection_name:state.name,collectionID:'20001',schema:native};},
  async listAliases(){return {...ok,aliases:[]};},
  async insert(input){event('insert');for(const row of input.data)state.rows.set(row.id,structuredClone(row));return {...ok,insert_cnt:String(input.data.length)};},
  async flush(){event('flush');return {...ok,coll_segIDs:{[state.name]:{data:['101']}}};},
  async getFlushState(){return {...ok,flushed:true};},
  async createIndex(input){event('index');state.index=structuredClone(input);return {error_code:'Success'};},
  async describeIndex(){const i=state.index;return {...ok,index_descriptions:[{field_name:'embedding',index_name:i.index_name,state:'Finished',params:[{key:'index_type',value:i.index_type},{key:'metric_type',value:i.metric_type},...(Object.keys(i.params??{}).length?[{key:'params',value:JSON.stringify(i.params)}]:[])]}]};},
  async loadCollectionAsync(){event('load');state.loaded=true;return {error_code:'Success'};},async getLoadingProgress(){return {...ok,progress:'100'};},
  async getLoadState(){return {...ok,state:state.loaded?'LoadStateLoaded':'LoadStateNotLoad'};},
  async query(input){if(input.output_fields[0]==='count(*)')return {...ok,data:[{'count(*)':String(state.rows.size)}]};
   const data=input.exprValues.ids.map(id=>structuredClone(state.rows.get(id))).filter(Boolean);if(state.mode==='readback-drift'&&data.length)data[0].content='changed';return {...ok,data};},
  async closeConnection(){state.closed++;},
 }:{
  indices:{
   async getIndexTemplate(){state.events.push({type:'composable-templates'});return {index_templates:structuredClone(state.composableTemplates)};},
   async getTemplate(){state.events.push({type:'legacy-templates'});return structuredClone(state.legacyTemplates);},
   async exists(){return state.exists;},
   async create(input){event('create');state.exists=true;state.name=input.index;state.mappings=structuredClone(input.mappings);state.settings=structuredClone(input.settings);
    if(state.mode==='pipeline-injection')state.settings.final_pipeline='production-pipeline';if(state.mode==='unknown-setting')state.settings.lifecycle={name:'production-policy'};
    if(state.mode==='mapping-injection')state.mappings.properties.content={type:'keyword'};return {acknowledged:true};},
   async get(){state.events.push({type:'target-inspection'});return {[state.name]:{mappings:structuredClone(state.mappings),aliases:state.mode==='alias-injection'?{production:{}}:{},settings:{index:{...structuredClone(state.settings),uuid:'new-es-id',blocks:{write:state.blocked}}}}};},
   async refresh(){event('refresh');return {_shards:{failed:0}};},async addBlock(){event('block');state.blocked=true;return {acknowledged:true};},
  },
  async bulk(input){event('bulk');const items=[];for(let i=0;i<input.operations.length;i+=2){state.rows.set(input.operations[i].create._id,structuredClone(input.operations[i+1]));items.push({create:{status:201}});}return {errors:false,items};},
  async openPointInTime(){return {id:'target-pit',_shards:{failed:0}};},
  async search(input){return {pit_id:'target-pit',timed_out:false,_shards:{failed:0},hits:{total:{relation:'eq',value:state.rows.size},hits:input.search_after?[]:[...state.rows].map(([id,row],i)=>({_id:id,_source:structuredClone(row),sort:[i]}))}};},
  async closePointInTime(){state.events.push({type:'pit-close'});return {succeeded:true};},async close(){state.closed++;},
 };
 return state;
}
