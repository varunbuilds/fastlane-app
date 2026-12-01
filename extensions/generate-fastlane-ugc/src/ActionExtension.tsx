import "@shopify/ui-extensions/preact";
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";

type JobFormat = "influencer_video" | "hook_demo" | "slideshow";

interface ProductDetails {
  id: string;
  title: string;
  description: string;
  status: string;
  featuredImageUrl: string | null;
}

interface ProductQueryResponse {
  data?: {
    product?: {
      id: string;
      title: string;
      description: string;
      status: string;
      featuredImage?: {
        url: string;
      } | null;
    } | null;
  };
  errors?: Array<{ message: string }>;
}

interface ExtensionGenerateResponse {
  ok: boolean;
  jobId?: string;
  error?: string;
}

export default async function renderExtension() {
  render(<ActionExtension />, document.body);
}

function ActionExtension() {
  const { close, data } = shopify;
  const productId = data.selected?.[0]?.id ?? "";

  const [product, setProduct] = useState<ProductDetails | null>(null);
  const [loadingProduct, setLoadingProduct] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [format, setFormat] = useState<JobFormat>("influencer_video");
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [createdJobId, setCreatedJobId] = useState<string | null>(null);

  useEffect(() => {
    if (!productId) {
      setLoadError("No product selected.");
      setLoadingProduct(false);
      return;
    }

    let cancelled = false;

    async function fetchProduct() {
      setLoadingProduct(true);
      setLoadError(null);

      try {
        const response = await fetch("shopify:admin/api/graphql.json", {
          method: "POST",
          body: JSON.stringify({
            query: `query GetProductForFastlaneUgc($id: ID!) {
              product(id: $id) {
                id
                title
                description
                status
                featuredImage {
                  url
                }
              }
            }`,
            variables: { id: productId },
          }),
        });

        if (!response.ok) {
          throw new Error(`Shopify GraphQL request failed (${response.status})`);
        }

        const json = (await response.json()) as ProductQueryResponse;
        if (json.errors?.length) {
          throw new Error(json.errors.map((e) => e.message).join("; "));
        }

        const node = json.data?.product;
        if (!node) {
          throw new Error("Could not load product details.");
        }

        if (!cancelled) {
          setProduct({
            id: node.id,
            title: node.title,
            description: node.description,
            status: node.status,
            featuredImageUrl: node.featuredImage?.url ?? null,
          });
        }
      } catch (err) {
        if (!cancelled) {
          setLoadError(
            err instanceof Error ? err.message : "Failed to load product.",
          );
        }
      } finally {
        if (!cancelled) {
          setLoadingProduct(false);
        }
      }
    }

    void fetchProduct();
    return () => {
      cancelled = true;
    };
  }, [productId]);

  const handleGenerate = async () => {
    if (!product || !product.featuredImageUrl || submitting) return;

    setSubmitting(true);
    setSubmitError(null);
    setCreatedJobId(null);

    try {
      const response = await fetch("/api/extension-generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          productId: product.id,
          productTitle: product.title,
          sourceImageUrl: product.featuredImageUrl,
          format,
        }),
      });

      const json = (await response.json()) as ExtensionGenerateResponse;
      if (!response.ok || !json.ok || !json.jobId) {
        throw new Error(json.error || "Failed to queue AI UGC generation.");
      }

      setCreatedJobId(json.jobId);
    } catch (err) {
      setSubmitError(
        err instanceof Error
          ? err.message
          : "Failed to queue AI UGC generation.",
      );
    } finally {
      setSubmitting(false);
    }
  };

  const canGenerate =
    Boolean(product?.featuredImageUrl) &&
    !loadingProduct &&
    !submitting &&
    !createdJobId;

  return (
    <s-admin-action heading="Generate Fastlane AI UGC Video">
      <s-stack direction="block" gap="base">
        {loadingProduct && (
          <s-stack direction="inline" gap="small" alignItems="center">
            <s-spinner accessibilityLabel="Loading product details" />
            <s-text>Loading product details...</s-text>
          </s-stack>
        )}

        {loadError && (
          <s-banner heading="Unable to load product" tone="critical">
            <s-text>{loadError}</s-text>
          </s-banner>
        )}

        {product && (
          <s-stack direction="block" gap="base">
            <s-stack direction="inline" gap="small" alignItems="center">
              <s-text type="strong">{product.title}</s-text>
              <s-badge
                tone={product.status === "ACTIVE" ? "success" : "info"}
              >
                {product.status}
              </s-badge>
            </s-stack>

            {product.description && (
              <s-text tone="neutral">
                {product.description.length > 160
                  ? `${product.description.slice(0, 159)}…`
                  : product.description}
              </s-text>
            )}

            {!product.featuredImageUrl && (
              <s-banner heading="Featured image required" tone="warning">
                <s-text>
                  Add a featured image to this product before generating an AI
                  UGC video.
                </s-text>
              </s-banner>
            )}

            <s-select
              label="Video Format"
              value={format}
              disabled={submitting || Boolean(createdJobId)}
              onChange={(event) => {
                const target = event.currentTarget as { value?: string };
                if (target.value) {
                  setFormat(target.value as JobFormat);
                }
              }}
            >
              <s-option value="influencer_video">Influencer Video</s-option>
              <s-option value="hook_demo">Hook + Demo</s-option>
              <s-option value="slideshow">Slideshow</s-option>
            </s-select>
          </s-stack>
        )}

        {submitError && (
          <s-banner heading="Generation failed" tone="critical">
            <s-text>{submitError}</s-text>
          </s-banner>
        )}

        {createdJobId && (
          <s-banner heading="AI UGC video queued!" tone="success">
            <s-text>
              Job ID: {createdJobId}. Open the Fastlane AI UGC Studio dashboard
              to preview and publish your video once rendering completes.
            </s-text>
          </s-banner>
        )}
      </s-stack>

      <s-button
        slot="primary-action"
        variant="primary"
        disabled={!canGenerate}
        loading={submitting}
        onClick={handleGenerate}
      >
        Generate AI UGC Video
      </s-button>
      <s-button slot="secondary-actions" onClick={() => close()}>
        Close
      </s-button>
    </s-admin-action>
  );
}
