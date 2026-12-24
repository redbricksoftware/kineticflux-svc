# Everything svc does in Vault. The integration tests give svc a token with this
# file and svc-org-vault-decrypt.hcl and nothing else, so what is missing here
# fails there. The AppRole of svc must have BOTH policies.
# Runbook: meta/processes/runbooks/vault-deployment.md, sections 2 and 9.4.

# Secrets of organizations. Metadata deletes a secret with all its versions;
# destroy removes a plaintext version once the encrypted one is in place.
path "secret/data/orgs/*" {
  capabilities = ["create", "update", "read"]
}
path "secret/metadata/orgs/*" {
  capabilities = ["read", "delete"]
}
path "secret/destroy/orgs/*" {
  capabilities = ["create", "update"]
}

# Credentials of the platform itself: OAuth apps of connectors, model provider key.
path "secret/data/connector-apps/*" {
  capabilities = ["create", "update", "read"]
}
path "secret/metadata/connector-apps/*" {
  capabilities = ["delete"]
}
path "secret/destroy/connector-apps/*" {
  capabilities = ["create", "update"]
}
path "secret/data/assist/platform/*" {
  capabilities = ["create", "update", "read"]
}
path "secret/metadata/assist/platform/*" {
  capabilities = ["delete"]
}

# At boot svc compares the keys that exist with the vaults in its database.
path "transit/keys" {
  capabilities = ["list"]
}

# The key of each organization. "keys" covers create, rotate and config (which
# versions may decrypt). Decrypting is not here: see svc-org-vault-decrypt.hcl.
path "transit/keys/org-kek-*" {
  capabilities = ["create", "read", "update"]
}
path "transit/encrypt/org-kek-*" {
  capabilities = ["update"]
}

# The key that seals K_derived for the automatic unlock after a restart. svc
# uses it with its own token, never with a child token.
path "transit/keys/org-unseal-*" {
  capabilities = ["create", "read", "update"]
}
path "transit/encrypt/org-unseal-*" {
  capabilities = ["update"]
}
path "transit/decrypt/org-unseal-*" {
  capabilities = ["update"]
}

# One identity per organization, made when its vault is created. Only its name and
# metadata: with "policies" or "id" svc could give any right to its own identity.
path "identity/entity" {
  capabilities = ["create", "update"]
  required_parameters = ["name"]
  allowed_parameters = {
    "name" = ["kf-org-*"]
    "metadata" = []
  }
}
path "identity/entity/name/kf-org-*" {
  capabilities = ["read"]
}

# Every decryption uses a child token of 60 seconds with svc-org-vault-decrypt.
# Vault only gives a child policies that its parent has.
path "auth/token/create" {
  capabilities = ["update"]
}

# svc writes svc-org-vault-decrypt at each boot. Only with exactly this content:
# svc has that policy itself, so with a free choice it could give itself any right.
path "sys/policies/acl/svc-org-vault-decrypt" {
  capabilities = ["create", "update"]
  allowed_parameters = {
    "policy" = ["path \"transit/decrypt/org-kek-*\" {\n  capabilities = [\"update\"]\n}\n\npath \"transit/rewrap/org-kek-*\" {\n  capabilities = [\"update\"]\n}\n"]
  }
}
