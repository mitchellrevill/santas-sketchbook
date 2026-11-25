using './main.bicep'

param existingAcrPullAssignmentName = 'd1aebc0e-b752-4fc2-a6a6-5a33bd6abe5c'
param existingFoundryInferenceAssignmentName = 'ad6eb40d-2e51-4e96-ade4-53cc032bc9c4'
param imageDigest = readEnvironmentVariable('SKETCHBOOK_IMAGE_DIGEST')
param csrfToken = readEnvironmentVariable('SKETCHBOOK_CSRF_TOKEN')
param sitePasscode = readEnvironmentVariable('SKETCHBOOK_SITE_PASSCODE')
param enableHostedFoundry = true
