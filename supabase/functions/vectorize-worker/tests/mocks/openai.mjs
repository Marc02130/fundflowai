export const embeddingInputs = [];

export function resetOpenAI() {
  embeddingInputs.length = 0;
}

export default class OpenAI {
  constructor() {}

  embeddings = {
    create: async ({ input }) => {
      embeddingInputs.push(input);
      return { data: [{ embedding: [0.01, 0.02, 0.03] }] };
    },
  };
}
