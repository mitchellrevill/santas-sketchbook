param location string
param appPrincipalId string = ''
param existingInferenceAssignmentName string = ''
param voiceModelName string = 'gpt-live-1'
param voiceModelVersion string = '2026-09-10'
param voiceCapacity int = 10

var accountName = 'ai-santas-sketchbook-${uniqueString(resourceGroup().id)}'
var drawingModelName = 'gpt-6.1-terra'
var imageModelName = 'gpt-image-2.5-flare'
var deployVoice = !empty(voiceModelVersion)
var inferenceRole = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '5e0bd9bd-7b93-4f28-af87-19fc36ad61bd')

resource account 'Microsoft.CognitiveServices/accounts@2025-06-01' = {
  name: accountName
  location: location
  kind: 'AIServices'
  sku: {
    name: 'S0'
  }
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    allowProjectManagement: true
    customSubDomainName: accountName
    disableLocalAuth: true
    publicNetworkAccess: 'Enabled'
  }
}

resource project 'Microsoft.CognitiveServices/accounts/projects@2025-06-01' = {
  name: 'santas-sketchbook'
  parent: account
  location: location
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    displayName: 'Santa’s Sketchbook'
    description: 'Voice and drawing delegation for Santa’s Sketchbook.'
  }
}

resource drawing 'Microsoft.CognitiveServices/accounts/deployments@2025-06-01' = {
  name: drawingModelName
  parent: account
  sku: {
    name: 'DataZoneStandard'
    capacity: 10
  }
  properties: {
    model: {
      format: 'OpenAI'
      name: drawingModelName
      version: '2026-10-26'
    }
    versionUpgradeOption: 'NoAutoUpgrade'
  }
  // Foundry serialises project and model changes on the parent account.
  dependsOn: [
    project
  ]
}

resource voice 'Microsoft.CognitiveServices/accounts/deployments@2025-06-01' = if (deployVoice) {
  name: voiceModelName
  parent: account
  sku: {
    name: 'GlobalStandard'
    capacity: voiceCapacity
  }
  properties: {
    model: {
      format: 'OpenAI'
      name: voiceModelName
      version: voiceModelVersion
    }
    versionUpgradeOption: 'NoAutoUpgrade'
  }
  dependsOn: [
    drawing
  ]
}

resource appInference 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(appPrincipalId)) {
  name: empty(existingInferenceAssignmentName) ? guid(account.id, appPrincipalId, inferenceRole) : existingInferenceAssignmentName
  scope: account
  properties: {
    principalId: appPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: inferenceRole
  }
}

resource image 'Microsoft.CognitiveServices/accounts/deployments@2025-06-01' = {
  name: imageModelName
  parent: account
  sku: {
    name: 'GlobalStandard'
    capacity: 1
  }
  properties: {
    model: {
      format: 'OpenAI'
      name: imageModelName
      version: '2026-09-08'
    }
    versionUpgradeOption: 'NoAutoUpgrade'
  }
  // The account only accepts one project or model write at a time.
  dependsOn: [
    drawing
    voice
  ]
}

output accountId string = account.id
output projectEndpoint string = 'https://${account.name}.services.ai.azure.com/api/projects/${project.name}'
output azureOpenAIEndpoint string = 'https://${account.name}.openai.azure.com'
output drawingDeployment string = drawing.name
output voiceDeployment string = deployVoice ? voiceModelName : ''
output imageDeployment string = image.name
