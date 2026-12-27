import { prepareJsonl, type LocalFile, type WorkerMessage } from './large-file.ts';

const send = (message: WorkerMessage) => self.postMessage(message);
self.onmessage = (event: MessageEvent<LocalFile>) => {
  void prepareJsonl(event.data, (progress) => send({ progress })).then(
    (result) => send({ result }),
    (e: Error) => send({ error: e.message }),
  );
};
