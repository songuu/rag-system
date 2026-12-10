# 私有共享分片 owner / provider dispatch

线上查询继续使用 document 布局。本协议写入独立共享资源并保留操作事实；completed、flush/load、ES write-block 均不签发可信 seal，不激活 root，也不授权物理删除。

## 部署前置条件

应用完整迁移至0041，核对 readiness checksum、11项 operator 入口和24个禁止直调helper。operator为独立LOGIN，只有两张配置表SELECT，无原表DML、backend attest或root/seal权限。应用账户不能调用新入口或读取三张journal表。

安装0042后readiness要求0042，operator仍为11入口、helper拒权增至32项。新可信seal必须从尚无0041 operation的新请求开始，由独立服务控制完整凭据lineage；见[可信双seal操作说明](corpus-trusted-seals.md)。旧completed记录不因此获得seal权限。

生产端口默认disabled。独立可信coordinator须预先核对并attest`publication_resource_backends`中的backendId/backendIdentity，且在每次SDK操作前后断言对应endpoint/backend、exact resource与credential scope。Milvus SDK目前没有足够的稳定cluster身份接口，endpoint/版本hash不能替代该部署证据。ES使用固定backendIdentity格式与实时cluster_uuid比对。测试callback或匿名本地服务不证明生产权限隔离。

新Milvus/ES端口使用`rag_corpus_<physicalGeneration去连字符>`；不得放宽旧逐文档角色到其他namespace。`buildCorpusElasticsearchWriterRole`构造单个精确resource权限合同，包含用于实时cluster_uuid核对的只读cluster monitor（[API要求](https://www.elastic.co/docs/api/doc/elasticsearch/operation/operation-info)），creator/observer/maintenance权限仍由私有coordinator配置。两个SDK均关闭隐式重试与failover；Milvus另禁用SDK内部SchemaMismatch schema-cache重发，不能只设置maxRetries=0。禁止直接复用旧单文档publisher或seal。

## 调用顺序

1. 按0038/0039协议获得当前request、lease和sealed shard plan，保留原身份。每个非空shard/provider各有独立operation；空shard没有物理资源。
2. 使用`runPostgresCorpusProviderDispatch({postgresConfig,request,port,env?,timeoutMs?})`，由工厂固定构造真实非pooled owner及同一operator client上的build/journal store；不接受结构注入owner或journal。低层`runCorpusProviderDispatch`只供可信测试，不能签发真实SDK端口接受的Postgres issuer许可。
3. 显式配置private provider port后调用该真实PG工厂。driver读取≤1000个frozen headers并验证plan，逐页读取0040 feed，构造physical row及增量manifest，按最多64行/1MiB实际或保守wire字节重装批次。
4. 每步先持久begin。只有首次`issued:true`才由runtime私有WeakMap签发一次性permit；adapter在身份核对后消费permit，最后check当前source/owner/lease，再发出一个mutation。重复begin为issued:false，禁止重发。
5. Milvus执行create→index→insert*→flush→load；ES执行create→insert*→refresh→write_block。ACK绑定真实collectionID/indexUUID，与resource registry和publisher pin原子保存。最终仅返回命令链/来源manifest事实。

ownerToken是私有随机UUID secret，数据库只存hash，不能写入日志/DTO/报告。SQL历史读取按原scope/request/fence/shard/provider分页，limit≤100；禁止整份journal或内容/向量物化。

## 超时、掉ACK与核对

- begin响应不明：使用原tuple历史read；即使发现started，也不能据此补发RPC。原owner不跨session接管，新buildFence分配新物理身份。
- RPC失败、ES部分bulk/409、Milvusinsert结果不明：保留unknown，不重发。Milvus重复PK可能产生重复物理行，不能把一次干净查询或撤销grant当已排空证明。
- 已发RPC晚到成功：尝试按原owner secret/command记录历史ACK和资源pin，即使lease/source/fence已变化；operation仍保持unknown，不能继续写。
- 本地timeout时保留可用合作owner锁直至旧callback settle；真正PG连接丢失不能fence远端已发请求。若晚到ACK无法写入，不能声称资源已被pin保护，保留原operation/name/marker等待独立核对。
- `observeCorpusProviderDispatch`只读核对原资源ID/marker/backend并追加历史观察。matching可保护精确资源，但不重开operation、不证明drain、不释放pin。

新publisher pin的active/unknown状态在本片都保留；旧generic finish/reconciliation入口也不能释放或删除。GC fingerprint已纳入新journal/事件，历史扫描超限显式54000，不能截断未知writer后给出clear证明。未知创建没有实际resourceId时，不能用拟议名称替代ID或按名称删除。

## 验收方式

`pnpm test:corpus-provider-dispatch`运行默认定向回归。真实PG和SDK演练必须显式使用各测试文件的本地opt-in，临时PG无持久卷，远端仅使用新随机namespace。成功清理需核对actual ID和owner marker，所有mutation promise已settle；未知身份或未排空不盲删。测试报告须区分synthetic SQL source seal、实际SDK RPC与生产authority，并销毁临时凭据。

完整门禁包括独立code/TS/DB/security复审、真实PG状态机/权限/GC、真实多文档多批次SDK回读、metadata owner-only隔离恢复、完整pnpm test、tsc、ESLint、build/postbuild、41迁移逐字节匹配和关键源码前后一致。通过后再推进可信双seal与root/resource/pin/CAS、shared查询和备份v2。
