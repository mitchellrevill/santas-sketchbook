# Azure infrastructure and local verification

`main.bicep` defines the resource group, UK South Container Apps Consumption environment, Basic registry, managed identity, registry pull role and the HTTPS app with zero to one replica. `preview.bicepparam` uses the existing registry role assignment and running image digest. It reads `SKETCHBOOK_CSRF_TOKEN` from the operator's environment. Use the current secret when adopting the existing deployment to keep tokens valid in open browser tabs. For a new environment, supply a new secret and omit the existing role assignment ID.

The Foundry module defines an Entra-only account and project in Sweden Central. GPT‑6.1 Terra is pinned to version `2026-10-26` on `DataZoneStandard` for drawing, assessment and review. `enableHostedFoundry` defaults to false, so the public app runs in drawing mode. For a later AI-enabled release, use an image built from this source and arrange authenticated access and usage controls.

The Azure subscription catalogue lists `gpt-live-1` version `2026-09-10` on `GlobalStandard` in Sweden Central. Azure availability of the requested `gpt-live-1.1` is unverified. The template keeps that model name and skips voice provisioning until a supported version is supplied. Selecting `gpt-live-1` requires explicitly setting both the model name and version. [Microsoft model catalogue](https://learn.microsoft.com/en-us/azure/foundry/foundry-models/concepts/models-sold-directly-by-azure-region-availability)

## Local checks

From the repository root:

```powershell
npm ci
npm test
npm run test:browser
az bicep build --file infra/main.bicep --stdout | Out-Null
```

The automated tests stub provider responses. To check drawing mode manually, run `npm start` and open <http://localhost:3017>. The app binds to loopback in local mode.

## Local checks against Foundry after approval

Use Azure CLI sign-in with **Cognitive Services OpenAI User** on the Foundry account. Take the endpoint and deployment names from the Bicep outputs or an existing authorised Foundry resource. Set these values in the local shell or ignored `.env`:

```dotenv
AI_BACKEND=foundry
AZURE_OPENAI_ENDPOINT=https://<foundry-account>.openai.azure.com
AZURE_OPENAI_DRAWING_DEPLOYMENT=gpt-6.1-terra
AZURE_OPENAI_LIVE_DEPLOYMENT=
```

Set `AZURE_OPENAI_LIVE_DEPLOYMENT` to the actual voice deployment name when available. Start the app and check that `/api/config` reports `foundry` and the expected voice state. Use a synthetic sketch and an adult voice to check microphone connection, a spoken reply, a delegated drawing request, Undo and Stop. Image conversion still requires the separate OpenAI image provider. [GPT-Live WebRTC API](https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/gpt-live-webrtc) · [Azure Responses API](https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/responses)
