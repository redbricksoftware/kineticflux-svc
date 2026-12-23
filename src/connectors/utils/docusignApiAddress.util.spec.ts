import { docusignApiAddress } from './docusignApiAddress.util.js';

describe('docusignApiAddress (runner-060-03)', () => {
  it.each(['https://demo.docusign.net', 'https://na3.docusign.net/', 'https://eu.docusign.net/restapi', 'https://www.docusign.net'])('%s belongs to DocuSign', (address) => {
    expect(docusignApiAddress(address)).toBe(`https://${new URL(address).hostname}/restapi`);
  });

  it.each([
    'http://na3.docusign.net',
    'https://na3.docusign.net:8443',
    'https://docusign.net.evil.example',
    'https://na3.docusign.net.evil.example',
    'https://na3.docusign.network',
    'https://evildocusign.net',
    'https://evil.example/docusign.net',
    'https://na3.docusign.net@evil.example',
    'https://user:pw@na3.docusign.net',
    'https://169.254.169.254',
    'na3.docusign.net',
    '',
    undefined,
    { href: 'https://na3.docusign.net' },
  ])('%s does not', (address) => {
    expect(docusignApiAddress(address)).toBeNull();
  });
});
