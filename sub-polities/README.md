# Recursive Sub-Polities (`sub-polities/`)

This directory holds nested local governments (地方分権・再帰的サブ政府) created under Article 8 of `constitution/charter.ts`.

Each sub-polity mirrors the exact same structure (`constitution/` + `laws/`) while bounded by the parent polity's `SubPolityGrant` validated via `constitution/capabilities.ts#validateSubPolityGrant`.
