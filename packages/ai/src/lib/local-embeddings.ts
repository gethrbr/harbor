/**
 * Embeddings computed on this machine, for the local edition: no key, no
 * network, no cost. The model is all-MiniLM-L6-v2 (384 dimensions, 23 MB
 * quantized). MiniLM scores the same pair lower than OpenAI, so recall reads its
 * cosines at bars of its own (the backend's `KG_DEFAULT_COSINE_FLOOR`). On 2,275
 * real prompts no other small or base model served the best rule more often,
 * and the larger ones were three to six times slower. English-first: rules in another language get weaker semantic recall, and the
 * word-match arm still works. The runtime (`@huggingface/transformers`) and the
 * model ship in the local edition only. Without them an embed throws, and every
 * caller degrades to "stored without a vector".
 */

/** The model id stored beside each vector. Vectors are compared only with vectors of the same id. */
export const LOCAL_EMBEDDING_MODEL = 'local/all-MiniLM-L6-v2';

const HF_MODEL_ID = 'Xenova/all-MiniLM-L6-v2';

export function isLocalEmbeddingModel(model: string | undefined): boolean {
  return model === LOCAL_EMBEDDING_MODEL;
}

interface FeatureTensor {
  tolist(): number[][];
}

type FeatureExtractor = (
  texts: string[],
  options: { pooling: 'mean'; normalize: boolean }
) => Promise<FeatureTensor>;

interface TransformersModule {
  env: { allowRemoteModels: boolean; localModelPath: string; cacheDir: string };
  pipeline: (task: 'feature-extraction', model: string, options: { dtype: 'q8' }) => Promise<FeatureExtractor>;
}

let extractor: Promise<FeatureExtractor> | null = null;

/** Loaded once per process; a failed load is retried on the next call. */
function loadExtractor(): Promise<FeatureExtractor> {
  if (extractor === null) {
    extractor = (async () => {
      // A variable, so TypeScript does not resolve a module the cloud build lacks.
      const moduleName = '@huggingface/transformers';
      const transformers = (await import(moduleName)) as TransformersModule;
      const dir = process.env['HARBOR_EMBED_MODEL_DIR'];
      if (dir) {
        // The image carries the model. Never fetch one at run time.
        transformers.env.allowRemoteModels = false;
        transformers.env.localModelPath = dir;
        transformers.env.cacheDir = dir;
      }
      return transformers.pipeline('feature-extraction', HF_MODEL_ID, { dtype: 'q8' });
    })();
    extractor.catch(() => {
      extractor = null;
    });
  }
  return extractor;
}

/** Unit vectors, index-aligned with `texts`. */
export async function embedLocally(texts: readonly string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  const extract = await loadExtractor();
  const output = await extract([...texts], { pooling: 'mean', normalize: true });
  return output.tolist();
}
