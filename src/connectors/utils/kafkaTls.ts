/**
 * Whether a Kafka connection uses TLS. The form stores `ssl` as 'true' or 'false', or
 * leaves it out. Off only when that was chosen: without TLS the password is readable on
 * the network. The test of a connection and its runs both ask here. (svc-031-04, svc-035-02)
 */
export function kafkaUsesTls(ssl: unknown): boolean {
  return ssl !== false && ssl !== 'false';
}
