import { getExternalImageDigestForTag, getExternalImageSBOMRef, getBatchExternalSBOMRefs, getBatchDigestsForTags, teamOwnsDigest, type ImageRefTag, type SBOMRef } from "@/lib/externalimage/externalimage"
import { parseImageRef, type ExternalImageArchitecture } from "@/lib/externalimage/registry"
import { NextRequest, NextResponse } from "next/server"
import { findServiceAccountWithValue } from "@/lib/team/service-account"
import { SBOMPoolBusyError } from "@/lib/sbom/pool"
import { getSBOMReport, SBOMReadError } from "@/lib/sbom/report"
import { UnsupportedSBOMFormatError } from "@/lib/sbom/merger"
import { traceFunction, withTrace } from "@/lib/observability/tracing"


export async function GET(request: NextRequest) {
  return withTrace('api.external_image.sbom', async (span) => {
    try {
      // Check for Authorization header
      const authHeader = request.headers.get('Authorization')
      if (!authHeader) {
        return NextResponse.json(
          { error: 'Authorization header required' },
          { status: 401 }
        )
      }

      // Extract Bearer token
      const tokenMatch = authHeader.match(/^Bearer\s+(.+)$/i)
      if (!tokenMatch) {
        return NextResponse.json(
          { error: 'Invalid authorization header format. Expected: Bearer <token>' },
          { status: 401 }
        )
      }

      const token = tokenMatch[1]

      // Authenticate the service account
      const authResult = await findServiceAccountWithValue(token)
      if (!authResult) {
        return NextResponse.json(
          { error: 'Invalid or expired service account token' },
          { status: 401 }
        )
      }

      const { teamId } = authResult

      span?.setAttribute('context.team_id', teamId)

      const { searchParams } = new URL(request.url)

      // Support single and multiple images using same parameter names
      const digests = searchParams.getAll('digest') // Single or multiple digests
      const imageURLs = searchParams.getAll('image_url') // Single or multiple image URLs
      const arch = searchParams.get('arch')
      const summaryOnly = searchParams.get('summary') === 'true'

      let dbArch: ExternalImageArchitecture | undefined
      if (arch === 'amd64') {
        dbArch = 'x86_64'
      } else if (arch === 'arm64') {
        dbArch = 'aarch64'
      } else if (arch !== null) {
        return NextResponse.json({ error: 'Invalid architecture. Supported: amd64, arm64' }, { status: 400 })
      }

      span?.setAttribute('context.digests.length', digests.length)
      span?.setAttribute('context.image_urls.length', imageURLs.length)
      if (arch) {
        span?.setAttribute('context.arch', arch)
      }

      // Validate parameters
      const hasInputs = digests.length > 0 || imageURLs.length > 0

      if (!hasInputs) {
        return NextResponse.json({
          error: 'Missing required parameters. Provide digest and/or image_url parameters'
        }, { status: 400 })
      }

      // Handle single image (backwards compatibility)
      if (digests.length + imageURLs.length === 1) {
        return await handleSingleImage(teamId, request.signal, digests[0] || null, imageURLs[0] || null, dbArch, arch, summaryOnly)
      }

      // Handle multiple images
      return await handleMultipleImages(teamId, request.signal, digests, imageURLs, dbArch, arch, summaryOnly)
    } catch (error) {
      if (request.signal.aborted) {
        return new NextResponse(null, { status: 499 })
      }
      if (error instanceof SBOMPoolBusyError) {
        return NextResponse.json({ error: 'SBOM processing is busy' }, { status: 503, headers: { 'Retry-After': '1' } })
      }
      console.error('Error retrieving SBOM:', error)
      span?.setAttribute('error.message', error instanceof Error ? error.message : String(error))
      return NextResponse.json(
        { error: 'Failed to retrieve SBOM' },
        { status: 500 }
      )
    }
  })
}

// Passing an ArrayBuffer directly to Response copies the entire report on
// the API thread. Stream a view over the buffer transferred by the worker.
function sbomResponse(body: ArrayBuffer, summaryOnly: boolean) {
  // Give each subscriber its own copy of the small shared summary.
  if (summaryOnly) {
    return new NextResponse(body, { headers: { 'Content-Type': 'application/json' } })
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(body))
      controller.close()
    },
  })
  return new NextResponse(stream, { headers: { 'Content-Type': 'application/json' } })
}

const handleSingleImage = traceFunction('api.external_image.sbom.handleSingleImage', async (teamId: string, signal: AbortSignal, digestParam: string | null, imageURL: string | null, dbArch?: ExternalImageArchitecture, responseArch?: string | null, summaryOnly = false): Promise<NextResponse> => {
  let digest = digestParam
  // If we have an image URL, validate access and get digest
  if (imageURL) {
    const imageUrlParsed = parseImageRef(imageURL)

    try {
      digest = await getExternalImageDigestForTag(teamId, imageUrlParsed.registry, imageUrlParsed.repository, imageUrlParsed.tag)
      if (!digest) {
        return NextResponse.json(
          { error: 'Tag not found for this external image' },
          { status: 404 }
        )
      }
    } catch {
      return NextResponse.json(
        { error: 'External image not found or access denied' },
        { status: 404 }
      )
    }
  }

  if (!digest) {
    return NextResponse.json({ error: 'Digest not found' }, { status: 404 })
  }

  // Validate that the team owns this digest
  const hasAccess = await teamOwnsDigest(teamId, digest)
  if (!hasAccess) {
    return NextResponse.json({ error: 'SBOM not found' }, { status: 404 })
  }

  const ref = await getExternalImageSBOMRef(digest, dbArch)
  const report = ref && await getSBOMReport(teamId, [ref], summaryOnly ? 'summary' : 'single', signal)
  if (!report) {
    return NextResponse.json({ error: 'SBOM not found' }, { status: 404 })
  }

  const response = sbomResponse(report.body, summaryOnly)
  if (ref.source) {
    response.headers.set('X-SecureBuild-SBOM_Source', ref.source)
  }

  response.headers.set('X-SecureBuild-Image_Digest', digest)
  if (responseArch) {
    response.headers.set('X-SecureBuild-Architecture', responseArch)
  }

  return response
},
  {
    getTags: (teamId: string, _signal: AbortSignal, digestParam: string | null, imageURL: string | null, dbArch?: ExternalImageArchitecture) => ({
      'args.team_id': teamId,
      'args.digest': digestParam,
      'args.image_url': imageURL,
      'args.arch': dbArch,
    })
  })

const handleMultipleImages = traceFunction('api.external_image.sbom.handleMultipleImages', async (teamId: string, signal: AbortSignal, inputDigests: string[], inputImages: string[], dbArch?: ExternalImageArchitecture, responseArch?: string | null, summaryOnly = false): Promise<NextResponse> => {
  const refs = await batchListSboms(teamId, inputDigests, inputImages, dbArch)
  let report
  try {
    report = await getSBOMReport(teamId, refs, summaryOnly ? 'summary' : 'merge', signal)
  } catch (error) {
    if (signal.aborted || error instanceof SBOMPoolBusyError || error instanceof SBOMReadError) {
      throw error
    }
    console.error('Failed to merge SBOMs:', error)
    const message = error instanceof UnsupportedSBOMFormatError ? error.message : 'Failed to merge SBOMs'
    return NextResponse.json({ error: message }, { status: 500 })
  }

  if (!report) {
    return NextResponse.json({ error: 'No SBOMs found for the requested images' }, { status: 404 })
  }

  const response = sbomResponse(report.body, summaryOnly)
  const allDigests = new Set(report.refs.map(ref => ref.digest))
  const sbomSources = report.refs.map(ref => ref.source).filter(Boolean)
  if (sbomSources.length > 0) {
    response.headers.set('X-SecureBuild-SBOM_Source', sbomSources.join(','))
  }
  response.headers.set('X-SecureBuild-Image_Count', allDigests.size.toString())
  response.headers.set('X-SecureBuild-Image_Digest', Array.from(allDigests).join(','))
  if (responseArch) {
    response.headers.set('X-SecureBuild-Architecture', responseArch)
  }

  return response
},
  {
    getTags: (teamId: string, _signal: AbortSignal, inputDigests: string[], inputImages: string[], dbArch?: ExternalImageArchitecture) => ({
      'args.team_id': teamId,
      'args.digests.length': inputDigests.length,
      'args.images.length': inputImages.length,
      'args.arch': dbArch,
    })
  })

const batchListSboms = traceFunction('api.external_image.sbom.batchListSboms', async (teamId: string, inputDigests: string[], inputImages: string[], arch: ExternalImageArchitecture = 'x86_64'): Promise<SBOMRef[]> => {
  const imageRefTags: ImageRefTag[] = []
  for (const imageUrl of inputImages) {
    const parsed = parseImageRef(imageUrl)
    imageRefTags.push({
      registry: parsed.registry,
      repository: parsed.repository,
      tag: parsed.tag
    })
  }

  const imageUrlDigests = imageRefTags.length > 0
    ? await getBatchDigestsForTags(teamId, imageRefTags)
    : []

  // Recheck ownership on every request, including ones that join a pending
  // summary. Keep repeated digests in the original order for SPDX IDs.
  const digests = [...inputDigests, ...imageUrlDigests].filter((digest): digest is string => !!digest)
  if (!digests.length) return []
  const accessible = await getBatchExternalSBOMRefs(teamId, [...new Set(digests)], arch)
  return digests.map(digest => accessible.get(digest)).filter((ref): ref is SBOMRef => !!ref)
},
  {
    getTags: (teamId: string, inputDigests: string[], inputImages: string[], arch: ExternalImageArchitecture = 'x86_64') => ({
      'args.team_id': teamId,
      'args.digests.length': inputDigests.length,
      'args.images.length': inputImages.length,
      'args.arch': arch,
    })
  })
