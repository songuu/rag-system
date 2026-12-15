/*
 * @Author: songyu
 * @Date: 2026-01-09 13:56:11
 * @LastEditTime: 2026-01-28 16:15:06
 * @LastEditor: songyu
 */
import type { LocalRAGSystem } from './rag-system';
import type { Trace } from './observability';
import { createStableErrorLog } from './security/error-redaction';

// 使用 globalThis 来确保在 Next.js 热重载时保持单例
// 这是 Next.js 推荐的方式来保持服务器端的单例
declare global {
  var ragSystemInstance: LocalRAGSystem | undefined;
  var ragSystemInitPromise: Promise<LocalRAGSystem> | undefined;
}

export async function getRagSystem(): Promise<LocalRAGSystem> {
  // 如果已经有初始化好的实例，直接返回
  if (globalThis.ragSystemInstance) {
    return globalThis.ragSystemInstance;
  }

  // 如果正在初始化，等待初始化完成
  if (globalThis.ragSystemInitPromise) {
    return globalThis.ragSystemInitPromise;
  }

  // 创建初始化 Promise 并存储到 globalThis
  globalThis.ragSystemInitPromise = (async () => {
    try {
      console.log('[RAG Instance] Creating new RAG system instance...');
      // 按需加载重型 RAG 运行时与追踪镜像依赖，避免 /api/health、/api/traces 等只读入口冷启动卡顿
      const [{ LocalRAGSystem }, { mirrorTraceToPostgres }, { mirrorTraceToLangSmith }] = await Promise.all([
        import('./rag-system'),
        import('./persistence/postgres-trace-store'),
        import('./langsmith/trace-mirror'),
      ]);

      const onTraceUpdate = (trace: Trace): void | Promise<void> => {
        // LangSmith is an external observability sink and remains best-effort.
        mirrorTraceToLangSmith(trace);

        try {
          const postgresWrite = mirrorTraceToPostgres(trace);
          if (trace.status === 'SUCCESS' || trace.status === 'ERROR') {
            return postgresWrite;
          }
          // Intermediate snapshots are queued in order but must not add database
          // latency to each retrieval/model event.
          void postgresWrite.catch((error) => {
            console.warn(
              '[PostgresTraceStore] intermediate trace mirror failed:',
              createStableErrorLog(error)
            );
          });
        } catch (error) {
          if (trace.status === 'SUCCESS' || trace.status === 'ERROR') {
            return Promise.reject(error);
          }
          console.warn(
            '[PostgresTraceStore] intermediate trace mirror failed:',
            createStableErrorLog(error)
          );
        }
      };

      // 使用空配置，让 LocalRAGSystem 从环境变量自动获取配置
      // LLM 使用 MODEL_PROVIDER
      // Embedding 使用 EMBEDDING_PROVIDER (独立配置)
      const instance = new LocalRAGSystem({
        onTraceUpdate,
      });

      // 初始化数据库
      await instance.initializeDatabase();

      // 存储实例到 globalThis
      globalThis.ragSystemInstance = instance;

      console.log('[RAG Instance] RAG system instance initialized successfully');

      return instance;
    } catch (error) {
      // 如果初始化失败，清除 Promise 以便下次重试
      globalThis.ragSystemInitPromise = undefined;
      throw error;
    }
  })();

  return globalThis.ragSystemInitPromise;
}

export function resetRagSystem() {
  console.log('[RAG Instance] Resetting RAG system instance...');
  globalThis.ragSystemInstance = undefined;
  globalThis.ragSystemInitPromise = undefined;
}

// 获取当前实例（不创建新实例）
export function getCurrentRagSystem(): LocalRAGSystem | undefined {
  return globalThis.ragSystemInstance;
}
