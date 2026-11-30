param location string
param foundryLocation string
param registryName string
param existingAcrPullAssignmentName string
param existingFoundryInferenceAssignmentName string
param imageDigest string
@secure()
param csrfToken string
@secure()
param sitePasscode string
param enableHostedFoundry bool
param galleryStorageName string
param voiceModelName string
param voiceModelVersion string
param voiceCapacity int

var appName = 'santas-sketchbook'
var port = 3017
var acrPullRole = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '7f951dda-4ed3-4680-a7ca-43fe172d538d')
var deployApp = !empty(imageDigest)
var galleryPath = '/mnt/sketchbook-gallery'
var galleryEnvironment = empty(galleryStorageName) ? [] : [
  { name: 'SKETCHBOOK_GALLERY_DIRECTORY', value: galleryPath }
]

resource environment 'Microsoft.App/managedEnvironments@2025-01-01' = {
  name: 'cae-santas-sketchbook-uksouth-dev'
  location: location
  properties: {
    appLogsConfiguration: {
      destination: 'none'
    }
    workloadProfiles: [
      {
        name: 'Consumption'
        workloadProfileType: 'Consumption'
      }
    ]
  }
}

resource registry 'Microsoft.ContainerRegistry/registries@2025-11-01' = {
  name: registryName
  location: location
  sku: {
    name: 'Basic'
  }
  properties: {
    adminUserEnabled: false
    roleAssignmentMode: 'LegacyRegistryPermissions'
    policies: {
      azureADAuthenticationAsArmPolicy: {
        status: 'enabled'
      }
    }
  }
}

resource appIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: 'id-santas-sketchbook-uksouth-dev'
  location: location
}

resource registryPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: empty(existingAcrPullAssignmentName) ? guid(registry.id, appIdentity.id, acrPullRole) : existingAcrPullAssignmentName
  scope: registry
  properties: {
    principalId: appIdentity.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: acrPullRole
  }
}

module foundry 'foundry.bicep' = {
  name: 'sketchbook-foundry'
  params: {
    location: foundryLocation
    appPrincipalId: enableHostedFoundry ? appIdentity.properties.principalId : ''
    existingInferenceAssignmentName: existingFoundryInferenceAssignmentName
    voiceModelName: voiceModelName
    voiceModelVersion: voiceModelVersion
    voiceCapacity: voiceCapacity
  }
}

var publicOrigin = 'https://${appName}.${environment.properties.defaultDomain}'
var passcodeEnvironment = empty(sitePasscode) ? [] : [
  { name: 'SKETCHBOOK_SITE_PASSCODE', secretRef: 'site-passcode' }
]
var foundryEnvironment = enableHostedFoundry ? [
  { name: 'AI_BACKEND', value: 'foundry' }
  { name: 'AZURE_CLIENT_ID', value: appIdentity.properties.clientId }
  { name: 'AZURE_OPENAI_ENDPOINT', value: foundry.outputs.azureOpenAIEndpoint }
  { name: 'AZURE_OPENAI_DRAWING_DEPLOYMENT', value: foundry.outputs.drawingDeployment }
  { name: 'AZURE_OPENAI_LIVE_DEPLOYMENT', value: foundry.outputs.voiceDeployment }
  { name: 'AZURE_OPENAI_IMAGE_DEPLOYMENT', value: foundry.outputs.imageDeployment }
] : []

resource app 'Microsoft.App/containerApps@2025-01-01' = if (deployApp) {
  name: appName
  location: location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${appIdentity.id}': {}
    }
  }
  properties: {
    environmentId: environment.id
    workloadProfileName: 'Consumption'
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: {
        external: true
        allowInsecure: false
        targetPort: port
        transport: 'auto'
      }
      registries: [
        { server: registry.properties.loginServer, identity: appIdentity.id }
      ]
      secrets: concat([
        { name: 'csrf-token', value: csrfToken }
      ], empty(sitePasscode) ? [] : [
        { name: 'site-passcode', value: sitePasscode }
      ])
    }
    template: {
      containers: [
        {
          name: appName
          image: '${registry.properties.loginServer}/santas-sketchbook@${imageDigest}'
          resources: {
            cpu: json('0.25')
            memory: '0.5Gi'
          }
          env: concat([
            { name: 'PUBLIC_ORIGIN', value: publicOrigin }
            { name: 'SKETCHBOOK_CSRF_TOKEN', secretRef: 'csrf-token' }
          ], passcodeEnvironment, foundryEnvironment, galleryEnvironment)
          volumeMounts: empty(galleryStorageName) ? [] : [
            { volumeName: 'gallery', mountPath: galleryPath }
          ]
        }
      ]
      volumes: empty(galleryStorageName) ? [] : [
        { name: 'gallery', storageType: 'AzureFile', storageName: galleryStorageName }
      ]
      scale: {
        minReplicas: 0
        maxReplicas: 1
        rules: [
          {
            name: 'http'
            http: {
              metadata: {
                concurrentRequests: '10'
              }
            }
          }
        ]
      }
    }
  }
  dependsOn: [
    registryPull
  ]
}

output url string = deployApp ? publicOrigin : ''
output registry string = registry.properties.loginServer
output foundryAccountId string = foundry.outputs.accountId
output foundryProjectEndpoint string = foundry.outputs.projectEndpoint
output azureOpenAIEndpoint string = foundry.outputs.azureOpenAIEndpoint
output drawingDeployment string = foundry.outputs.drawingDeployment
output voiceDeployment string = foundry.outputs.voiceDeployment
output imageDeployment string = foundry.outputs.imageDeployment
