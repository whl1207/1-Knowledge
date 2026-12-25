/**
 * kbRetrievalHost.selftest.ts — 主进程 kb_search 的宿主读取器 + 嵌入兜底回归
 *
 * 回归点：
 *  1. 主进程没有渲染层 getPlatform().fs，loadKnowledgeBase 必须能用宿主注入的 reader；
 *  2. 默认来源嵌入模型不可用时，应切换到设置里的嵌入兜底来源并真正用它算出查询向量。
 */

import { setKbTextReader, setKbVectorDbAdapter, retrieveKnowledge, loadKnowledgeBase } from './kbRetrieval'
import { buildKbRetrievalOptions } from './kbAiClient'
import { keywordSearchBlocks } from '@/services/learningSearch'

export interface KbRetrievalHostCase { name: string; ok: boolean; detail?: string }

export async function runKbRetrievalHostSelfTest(): Promise<KbRetrievalHostCase[]> {
  const cases: KbRetrievalHostCase[] = []
  const add = (name: string, ok: boolean, detail?: string) => cases.push({ name, ok, ...(detail ? { detail } : {}) })

  const kbData = {
    config: { version: '2.0', embedModel: 'primary-embed' },
    blocks: [
      { id: 'a', filePath: 'a.md', label: 'A', A: 'alpha', A_vector: [1, 0], contentHash: 'a' },
      { id: 'b', filePath: 'b.md', label: 'B', A: 'beta', A_vector: [0, 1], contentHash: 'b' },
    ],
    fileSummaries: {},
    fileIndex: {},
    questions: [],
  }

  // 1. 宿主注入 reader 后，loadKnowledgeBase 不再调用渲染层 getPlatform().fs（本测试进程里会报 IPC 不可用）
  try {
    setKbTextReader(async () => JSON.stringify(kbData))
    setKbVectorDbAdapter(null)
    const loaded = await loadKnowledgeBase('/__selftest__/host.kb')
    add('宿主注入 reader：主进程可直接加载 .kb', loaded.blocks.length === 2 && loaded.kbConfig?.embedModel === 'primary-embed')
  } catch (e: any) {
    add('宿主注入 reader：主进程可直接加载 .kb', false, e?.message || String(e))
  }

  // 2. 检索参数构造：带上当前来源，也带上设置页的嵌入兜底
  {
    const llm = {
      type: 'deepseek',
      deepseek: { api_key: 'sk-test', model: 'deepseek-chat' },
      ollama: { model_url: 'http://fallback.test:11434', embed_model: 'fb-embed' },
      embeddingFallback: { llmType: 'ollama', model: 'fb-embed' },
    }
    const ret = buildKbRetrievalOptions(llm, { providerType: 'deepseek', providerConfig: llm.deepseek, chatModel: 'deepseek-chat' })
    add('检索参数带当前来源', ret.llmType === 'deepseek' && ret.providerConfig?.model === 'deepseek-chat')
    add('检索参数带设置页嵌入兜底', ret.embedFallbackType === 'ollama' && ret.embedFallbackModel === 'fb-embed' && ret.embedFallbackProviderConfig?.model_url === 'http://fallback.test:11434')
  }

  // 2.5 关键词检索独立可用：不依赖嵌入模型与 .kbdb
  {
    const kw = keywordSearchBlocks('报销标准', [
      { label: 'A', content: '差旅报销标准按职级执行' },
      { label: 'B', content: '设备点检规程' },
    ], 5)
    add('关键词检索命中精确术语且不混入无关切片', kw.length === 1 && kw[0].label === 'A')
  }

  // 3. 默认来源嵌入模型不可用 → 真正切到兜底来源并完成向量检索
  const realFetch = globalThis.fetch
  const calls: string[] = []
  let primaryHasModel = false
  try {
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(typeof input === 'string' ? input : input?.url || '')
      calls.push(url)
      if (url.includes('primary.test') && url.endsWith('/models')) {
        // 第一次：默认来源没有可用模型；第二次：模型在列表里但实际嵌入调用失败
        return { ok: true, json: async () => ({ data: primaryHasModel ? [{ id: 'primary-embed' }] : [] }) } as any
      }
      if (url.includes('primary.test') && url.endsWith('/embeddings')) {
        return { ok: false, status: 500, json: async () => ({ error: { message: 'primary embedding unavailable' } }) } as any
      }
      if (url.includes('fallback.test') && url.endsWith('/api/tags')) {
        return { ok: true, json: async () => ({ models: [{ name: 'fb-embed' }] }) } as any
      }
      if (url.includes('fallback.test') && url.endsWith('/api/embed')) {
        const body = init?.body ? JSON.parse(String(init.body)) : {}
        const inputs = Array.isArray(body.input) ? body.input : [body.input]
        return {
          ok: true,
          json: async () => ({ embeddings: inputs.map((t: any) => String(t).includes('beta') ? [0, 1] : [1, 0]) }),
        } as any
      }
      throw new Error('unexpected fetch: ' + url)
    }) as any
    const res = await retrieveKnowledge('alpha', '/__selftest__/host.kb', {
      topK: 1,
      missingModelStrategy: 'fallback',
      llmType: 'openai',
      providerConfig: { base_url: 'http://primary.test/v1', api_key: 'k', model: 'gpt-test', embed_model: 'primary-embed' },
      embedModel: 'primary-embed',
      embedFallbackType: 'ollama',
      embedFallbackProviderConfig: { model_url: 'http://fallback.test:11434' },
      embedFallbackModel: 'fb-embed',
    })
    add('默认来源无嵌入模型时切到兜底模型', res.usedEmbedModel === 'fb-embed', JSON.stringify({ used: res.usedEmbedModel, calls }))
    add('兜底后仍完成向量检索', res.relevantBlocks.length === 1 && res.relevantBlocks[0].label === 'A', JSON.stringify(res.relevantBlocks))
    add('切换兜底模型时旧向量失效并按兜底模型重算', calls.filter(u => u.endsWith('/api/embed')).length >= 2, JSON.stringify(calls))

    primaryHasModel = true
    calls.length = 0
    const res2 = await retrieveKnowledge('alpha', '/__selftest__/host.kb', {
      topK: 1,
      missingModelStrategy: 'fallback',
      llmType: 'openai',
      providerConfig: { base_url: 'http://primary.test/v1', api_key: 'k', model: 'gpt-test', embed_model: 'primary-embed' },
      embedModel: 'primary-embed',
      embedFallbackType: 'ollama',
      embedFallbackProviderConfig: { model_url: 'http://fallback.test:11434' },
      embedFallbackModel: 'fb-embed',
    })
    add('默认来源模型在列表但嵌入调用失败 → 也切兜底', res2.usedEmbedModel === 'fb-embed' && res2.relevantBlocks.length === 1, JSON.stringify({ used: res2.usedEmbedModel, calls }))
  } catch (e: any) {
    add('默认来源无嵌入模型时切到兜底模型', false, (e?.stack || e?.message || String(e)))
  } finally {
    globalThis.fetch = realFetch
    setKbTextReader(null)
    setKbVectorDbAdapter(null)
  }

  return cases
}
