targetScope = 'subscription'

param resourceGroupName string = 'rg-santas-sketchbook-uksouth-dev-001'
param hostingLocation string = 'uksouth'
param foundryLocation string = 'swedencentral'
param registryName string = 'crsantasketchbookuks01'
param existingAcrPullAssignmentName string = ''
param existingFoundryInferenceAssignmentName string = ''
@description('Full sha256 digest in the santas-sketchbook repository. Leave empty to bootstrap the registry without starting the app.')
param imageDigest string = ''
@secure()
param csrfToken string = ''
@secure()
param sitePasscode string = ''
param enableHostedFoundry bool = false
@description('Name of an existing read/write Azure Files storage registration on the Container Apps environment.')
param galleryStorageName string = ''
param voiceModelName string = 'gpt-live-1'
@description('Azure catalogue version. Empty skips the voice model deployment.')
param voiceModelVersion string = '2026-09-10'
@minValue(1)
param voiceCapacity int = 10

resource group 'Microsoft.Resources/resourceGroups@2025-04-01' = {
  name: resourceGroupName
  location: hostingLocation
}

module stack 'sketchbook.bicep' = {
  name: 'sketchbook-infrastructure'
  scope: group
  params: {
    location: hostingLocation
    foundryLocation: foundryLocation
    registryName: registryName
    existingAcrPullAssignmentName: existingAcrPullAssignmentName
    existingFoundryInferenceAssignmentName: existingFoundryInferenceAssignmentName
    imageDigest: imageDigest
    csrfToken: csrfToken
    sitePasscode: sitePasscode
    enableHostedFoundry: enableHostedFoundry
    galleryStorageName: galleryStorageName
    voiceModelName: voiceModelName
    voiceModelVersion: voiceModelVersion
    voiceCapacity: voiceCapacity
  }
}

output url string = stack.outputs.url
output registry string = stack.outputs.registry
output foundryAccountId string = stack.outputs.foundryAccountId
output foundryProjectEndpoint string = stack.outputs.foundryProjectEndpoint
output azureOpenAIEndpoint string = stack.outputs.azureOpenAIEndpoint
output drawingDeployment string = stack.outputs.drawingDeployment
output voiceDeployment string = stack.outputs.voiceDeployment
output imageDeployment string = stack.outputs.imageDeployment
