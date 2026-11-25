using './main.bicep'

param existingAcrPullAssignmentName = 'd1aebc0e-b752-4fc2-a6a6-5a33bd6abe5c'
param imageDigest = 'sha256:e46c759cc08af6a402336da7b5dc650bc707e438ae6efd82e19c3d1ea0a15a16'
param csrfToken = readEnvironmentVariable('SKETCHBOOK_CSRF_TOKEN')
