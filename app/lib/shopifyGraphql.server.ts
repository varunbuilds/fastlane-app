export interface AdminGraphqlClient {
  graphql: (
    query: string,
    options?: { variables?: Record<string, unknown> },
  ) => Promise<Response>;
}

export interface StoreProduct {
  id: string;
  title: string;
  handle: string;
  description: string;
  status: "ACTIVE" | "DRAFT";
  featuredImageUrl: string | null;
  price: string | null;
}

interface ProductsQueryResponse {
  data?: {
    products?: {
      edges: Array<{
        node: {
          id: string;
          title: string;
          handle: string;
          description: string;
          status: string;
          featuredImage: { url: string } | null;
          variants: {
            edges: Array<{
              node: {
                price: string;
              };
            }>;
          };
        };
      }>;
    };
  };
  errors?: Array<{ message: string }>;
}

interface StagedUploadsCreateResponse {
  data?: {
    stagedUploadsCreate?: {
      stagedTargets: Array<{
        url: string | null;
        resourceUrl: string | null;
        parameters: Array<{
          name: string;
          value: string;
        }>;
      }>;
      userErrors: Array<{
        field: string[] | null;
        message: string;
      }>;
    };
  };
  errors?: Array<{ message: string }>;
}

interface ProductCreateMediaResponse {
  data?: {
    productCreateMedia?: {
      media: Array<{
        id: string;
        status: string;
        mediaContentType: string;
        alt: string | null;
      }>;
      mediaUserErrors: Array<{
        field: string[] | null;
        message: string;
      }>;
    };
  };
  errors?: Array<{ message: string }>;
}

const FETCH_STORE_PRODUCTS_QUERY = `#graphql
  query FetchStoreProducts {
    products(first: 25, sortKey: UPDATED_AT, reverse: true, query: "status:active OR status:draft") {
      edges {
        node {
          id
          title
          handle
          description
          status
          featuredImage {
            url
          }
          variants(first: 1) {
            edges {
              node {
                price
              }
            }
          }
        }
      }
    }
  }
`;

const STAGED_UPLOADS_CREATE_MUTATION = `#graphql
  mutation CreateStagedVideoUpload($input: [StagedUploadInput!]!) {
    stagedUploadsCreate(input: $input) {
      stagedTargets {
        url
        resourceUrl
        parameters {
          name
          value
        }
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const PRODUCT_CREATE_MEDIA_MUTATION = `#graphql
  mutation PublishVideoToProduct($productId: ID!, $media: [CreateMediaInput!]!) {
    productCreateMedia(productId: $productId, media: $media) {
      media {
        id
        status
        mediaContentType
        alt
      }
      mediaUserErrors {
        field
        message
      }
    }
  }
`;

function sanitizeAltText(altText: string): string {
  const cleaned = altText
    .replace(/["'`\\<>[\]{}]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 512);
  return cleaned || "AI UGC Product Video";
}

/**
 * Fetches up to 25 most recently updated ACTIVE or DRAFT products from the
 * merchant's Shopify store via the Admin GraphQL API.
 */
export async function fetchStoreProducts(
  admin: AdminGraphqlClient,
): Promise<StoreProduct[]> {
  const response = await admin.graphql(FETCH_STORE_PRODUCTS_QUERY);
  const json = (await response.json()) as ProductsQueryResponse;

  if (json.errors?.length) {
    throw new Error(
      `Shopify GraphQL error: ${json.errors.map((e) => e.message).join("; ")}`,
    );
  }

  const edges = json.data?.products?.edges ?? [];
  const products: StoreProduct[] = [];

  for (const { node } of edges) {
    if (node.status !== "ACTIVE" && node.status !== "DRAFT") {
      continue;
    }
    products.push({
      id: node.id,
      title: node.title,
      handle: node.handle,
      description: node.description,
      status: node.status,
      featuredImageUrl: node.featuredImage?.url ?? null,
      price: node.variants.edges[0]?.node.price ?? null,
    });
  }

  return products;
}

/**
 * Stages a generated AI UGC MP4 video via `stagedUploadsCreate` (with a clean
 * `.mp4` filename) and attaches it to a Shopify product's media gallery via
 * `productCreateMedia`.
 */
export async function publishVideoToProduct(
  admin: AdminGraphqlClient,
  productId: string,
  videoUrl: string,
  altText: string,
): Promise<{ mediaId: string; status: string }> {
  const cleanAlt = sanitizeAltText(altText);
  const filename = `fastlane-ugc-${Date.now()}.mp4`;

  // 1. Download the generated MP4 so we can stage it with Shopify.
  const videoRes = await fetch(videoUrl);
  if (!videoRes.ok) {
    throw new Error(
      `Failed to fetch generated video (${videoRes.status}) from ${videoUrl}`,
    );
  }
  const videoBuffer = await videoRes.arrayBuffer();
  if (videoBuffer.byteLength === 0) {
    throw new Error("Generated video file is empty.");
  }

  // 2. Request a Shopify staged upload target with a clean .mp4 filename.
  const stagedRes = await admin.graphql(STAGED_UPLOADS_CREATE_MUTATION, {
    variables: {
      input: [
        {
          filename,
          mimeType: "video/mp4",
          resource: "VIDEO",
          httpMethod: "POST",
          fileSize: String(videoBuffer.byteLength),
        },
      ],
    },
  });
  const stagedJson = (await stagedRes.json()) as StagedUploadsCreateResponse;

  if (stagedJson.errors?.length) {
    throw new Error(
      `Shopify GraphQL error: ${stagedJson.errors.map((e) => e.message).join("; ")}`,
    );
  }

  const stagedPayload = stagedJson.data?.stagedUploadsCreate;
  if (!stagedPayload) {
    throw new Error("Shopify stagedUploadsCreate returned an empty response.");
  }
  if (stagedPayload.userErrors.length > 0) {
    throw new Error(
      stagedPayload.userErrors.map((e) => e.message).join("; "),
    );
  }

  const target = stagedPayload.stagedTargets[0];
  if (!target?.url || !target.resourceUrl) {
    throw new Error("Shopify stagedUploadsCreate did not return a target URL.");
  }

  // 3. Upload the MP4 binary to the staged target.
  const formData = new FormData();
  for (const param of target.parameters) {
    formData.append(param.name, param.value);
  }
  formData.append(
    "file",
    new Blob([videoBuffer], { type: "video/mp4" }),
    filename,
  );

  const uploadRes = await fetch(target.url, {
    method: "POST",
    body: formData,
  });
  if (!uploadRes.ok) {
    const errText = await uploadRes.text().catch(() => "");
    throw new Error(
      `Shopify staged video upload failed (${uploadRes.status}): ${errText.slice(0, 200)}`,
    );
  }

  // 4. Attach the staged video resource to the Shopify product gallery.
  const response = await admin.graphql(PRODUCT_CREATE_MEDIA_MUTATION, {
    variables: {
      productId,
      media: [
        {
          alt: cleanAlt,
          mediaContentType: "VIDEO",
          originalSource: target.resourceUrl,
        },
      ],
    },
  });

  const json = (await response.json()) as ProductCreateMediaResponse;

  if (json.errors?.length) {
    throw new Error(
      `Shopify GraphQL error: ${json.errors.map((e) => e.message).join("; ")}`,
    );
  }

  const payload = json.data?.productCreateMedia;
  if (!payload) {
    throw new Error("Shopify productCreateMedia returned an empty response.");
  }

  if (payload.mediaUserErrors.length > 0) {
    throw new Error(
      payload.mediaUserErrors.map((e) => e.message).join("; "),
    );
  }

  const created = payload.media[0];
  if (!created) {
    throw new Error("Shopify productCreateMedia did not return created media.");
  }

  return {
    mediaId: created.id,
    status: created.status,
  };
}
