# No dependencies to install: the watcher only uses Node's standard library.
FROM node:24-alpine
WORKDIR /watcher
COPY package.json ./
COPY bin ./bin
COPY src ./src
# A checkout made with a strict umask has files only its owner can read, and the watcher runs as node.
RUN chmod -R a+rX /watcher
# The local ledger for providers whose keys can't carry a marker (Anthropic, Amazon Bedrock, OpenAI, OpenRouter, ElevenLabs, Resend, xAI). Mount a volume here.
RUN mkdir -p /var/lib/keyll && chown node:node /var/lib/keyll
USER node
CMD ["node", "bin/keyll-watcher.mjs", "run"]
