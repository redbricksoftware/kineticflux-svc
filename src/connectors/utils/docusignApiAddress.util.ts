/**
 * The address of the REST API for the `base_uri` of an account, or null when it is not one of DocuSign: the token goes there.
 * DocuSign names `demo.docusign.net`, `na3.docusign.net`, `eu.docusign.net` and the like.
 */
export function docusignApiAddress(baseUri: unknown): string | null {
  if (typeof baseUri !== 'string' || !URL.canParse(baseUri)) return null;
  const { protocol, hostname, port, username, password } = new URL(baseUri);
  if (protocol !== 'https:' || port || username || password || !/^([a-z0-9-]+\.)+docusign\.(net|com)$/.test(hostname)) return null;
  return `https://${hostname}/restapi`;
}
