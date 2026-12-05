export class StreamingApi {
  #chunks = [];
  #closed = false;

  async write(input) {
    if (this.#closed) {
      throw new Error('Stream is already closed');
    }
    this.#chunks.push(typeof input === 'string' ? input : Buffer.from(input).toString('utf8'));
  }

  async writeln(input) {
    await this.write(`${input}\n`);
  }

  async close() {
    this.#closed = true;
  }

  readAll() {
    return this.#chunks.join('');
  }
}
