/** Below this a piece costs more than its bytes: some 300 bytes for the object that holds it. */
const SMALL = 1024;
const BLOCK = 4 * SMALL;

/** The pieces of a body, in the order in which they came. Small ones are put together, so that memory goes with the bytes and not with the number of pieces. */
export class Pieces {
  bytes = 0;
  private pieces: Buffer[] = [];
  private block: Buffer | undefined;
  private inBlock = 0;

  /** How many are kept. */
  get count(): number {
    return this.pieces.length + (this.inBlock > 0 ? 1 : 0);
  }

  add(piece: Buffer): void {
    this.bytes += piece.length;
    if (piece.length >= SMALL) {
      this.closeBlock();
      this.pieces.push(piece);
      return;
    }
    if (this.inBlock + piece.length > BLOCK) this.closeBlock();
    this.block ??= Buffer.allocUnsafeSlow(BLOCK);
    this.inBlock += piece.copy(this.block, this.inBlock);
  }

  /** All of them as one. There is nothing left here then. */
  whole(): Buffer {
    this.closeBlock();
    const { pieces, bytes } = this;
    this.drop();
    return pieces.length === 1 ? pieces[0] : Buffer.concat(pieces, bytes);
  }

  drop(): void {
    this.pieces = [];
    this.block = undefined;
    this.inBlock = 0;
    this.bytes = 0;
  }

  private closeBlock(): void {
    if (this.inBlock === 0) return;
    this.pieces.push(Buffer.from(this.block!.subarray(0, this.inBlock)));
    this.inBlock = 0;
  }
}
