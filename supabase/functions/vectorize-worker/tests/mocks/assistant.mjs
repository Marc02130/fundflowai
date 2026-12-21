export const createdFiles = [];

export function resetAssistant() {
  createdFiles.length = 0;
}

export const assistantClient = {
  vectorStores: {
    create: async () => ({ id: 'vs_test' }),
    fileBatches: {
      createAndPoll: async () => ({ id: 'batch_test' }),
    },
  },
  files: {
    create: async (body) => {
      createdFiles.push(body);
      return { id: `file_${createdFiles.length}` };
    },
  },
};
