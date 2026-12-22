"""Response and request bodies of the Cloudana API, as TypedDicts (type hints only: values are plain dicts).

Written from the route schemas in client/api/src/routes/v1 and checked against the OpenAPI document at GET /v1/doc.
Responses omit the envelope's ``status: "success"``: the client strips it. Keys are the API's own (camelCase).
Money is in µCLD (1 CLD = 1,000,000 µCLD) unless a key says Usd; times are Unix milliseconds.
"""

from __future__ import annotations

from typing import Any, Dict, List, Literal, Optional, TypedDict

DeploymentKind = Literal["static", "container", "workstation", "endpoint"]
DeploymentStatus = Literal["queued", "assigned", "running", "unreachable", "stopped", "failed"]
WaitTarget = Literal["running", "stopped", "deleted"]


class Account(TypedDict):
    address: str
    balanceUcld: int
    heldUcld: int


class SpendCap(TypedDict):
    monthlyCapUcld: Optional[int]
    monthToDateUcld: int
    monthStartedAt: int
    updatedAt: Optional[int]


class _ChargeRequired(TypedDict):
    kind: Literal["hosting", "job"]
    #: The bill id (hosting) or the job id (job).
    id: str
    #: The deployment's name, or the job's work type.
    name: str
    amountUcld: int
    #: When it was charged (ISO 8601).
    at: str
    #: The API key that created the deployment; None for a wallet session or a job.
    apiKeyId: Optional[str]


class Charge(_ChargeRequired, total=False):
    deploymentId: str
    jobId: str


class Pagination(TypedDict):
    total: int
    limit: int
    offset: int
    hasMore: bool


class ChargeList(TypedDict):
    #: Newest first.
    charges: List[Charge]
    pagination: Pagination


class Network(TypedDict, total=False):
    nodesOnline: int
    nodesBound: int
    jobsQueued: int
    jobsDone: int
    certificates: int
    mintedUcld: int
    burnedUcld: int
    verifiersToday: int
    epoch: int
    priceNcldPerTmac: int
    priceExpiresAt: float
    baseFeeUcld: int
    priceNusdPerTmac: int
    baseFeeUsd: float
    usdPerCld: float
    prices: Dict[str, Any]
    lastSettledEpochAt: Optional[float]
    deploymentsRunning: int
    gpusOnline: int
    workstationsRunning: int
    regions: List[Dict[str, Any]]
    signature: Optional[Dict[str, Any]]


class TemplateCategory(TypedDict, total=False):
    title: str
    description: str
    templates: List[Dict[str, Any]]


class TemplateList(TypedDict):
    data: List[TemplateCategory]


class _CreateDeploymentRequired(TypedDict):
    name: str
    kind: DeploymentKind
    spec: Dict[str, Any]


class CreateDeploymentBody(_CreateDeploymentRequired, total=False):
    """The body of POST /v1/deployments and POST /v1/quote."""

    templateId: str
    labels: Dict[str, str]


class CapCheck(TypedDict):
    allowed: bool
    monthlyCapUcld: Optional[int]
    monthToDateUcld: int


class Quote(TypedDict):
    pricePerHourUcld: int
    pricePerHourUsd: float
    holdUcld: int
    balanceUcld: int
    capacityNow: bool
    spendCap: CapCheck
    keyCap: Optional[CapCheck]


class CreatedDeployment(TypedDict, total=False):
    id: str
    priceUcldPerHour: int
    priceUsdPerHour: float
    usdPerCld: float
    deploymentStatus: Literal["queued"]
    #: Added by the client: the Idempotency-Key sent (reuse it to retry safely).
    idempotencyKey: str
    #: Added by the client: True when the API replayed an earlier answer for this key.
    idempotentReplayed: bool


class _DeploymentRequired(TypedDict):
    id: str
    templateId: Optional[str]
    name: str
    kind: DeploymentKind
    status: DeploymentStatus
    statusReason: Optional[str]
    awaitingSecrets: bool
    node: Optional[str]
    endpoint: Optional[str]
    url: Optional[str]
    priceUcldPerHour: int
    createdAt: float
    assignedAt: Optional[float]
    startedAt: Optional[float]
    stoppedAt: Optional[float]
    lastProbeAt: Optional[float]
    probeOk: Optional[bool]
    spec: Dict[str, Any]
    labels: Dict[str, str]


class Deployment(_DeploymentRequired, total=False):
    tier: Literal["on-demand", "interruptible"]
    maxHours: int
    hoursUsed: float
    hoursLeft: float
    connect: Dict[str, str]
    gpu: Optional[Dict[str, Any]]
    portUrls: Dict[str, str]
    resumableUntil: Optional[float]
    parentId: str
    replicas: List[Dict[str, Any]]
    auth: Literal["public", "key"]
    logs: str
    placement: Dict[str, str]
    trust: Literal["community", "verified"]
    nodeFleet: Optional[Dict[str, Optional[str]]]


class DeploymentEvent(TypedDict):
    at: float
    level: Literal["info", "warn", "error"]
    message: str


class _DeploymentDetailRequired(TypedDict):
    deployment: Deployment
    events: List[DeploymentEvent]


class DeploymentDetail(_DeploymentDetailRequired, total=False):
    nodePubkey: str


class DeploymentList(TypedDict):
    deployments: List[Deployment]


class WaitResult(TypedDict):
    reached: bool
    outcome: Literal["reached", "terminal", "timeout"]
    deployment: Deployment


class DeploymentLogs(TypedDict):
    id: str
    node: Optional[str]
    tail: int
    source: Literal["node", "last_failure"]
    logs: str
    truncated: bool


class StoppedDeployment(TypedDict):
    deploymentStatus: Literal["stopped"]


class StartedDeployment(TypedDict, total=False):
    deploymentStatus: Literal["assigned"]
    idempotencyKey: str
    idempotentReplayed: bool


class Labels(TypedDict):
    labels: Dict[str, str]


class EndpointKey(TypedDict):
    id: str
    name: str
    prefix: str
    createdAt: float
    revokedAt: Optional[float]
    #: The visitor key (cld_ek_...), shown once.
    key: str


class CreatedEndpointKey(TypedDict):
    key: EndpointKey


class CreatedJob(TypedDict, total=False):
    jobId: str
    priceUcld: int
    balanceUcld: int
    idempotencyKey: str
    idempotentReplayed: bool


class _JobRequired(TypedDict):
    id: str
    workType: str
    n: int
    priceUcld: int
    public: bool
    status: str
    node: Optional[str]
    createdAt: float
    assignedAt: Optional[float]
    completedAt: Optional[float]
    certificate: Optional[Dict[str, Any]]


class Job(_JobRequired, total=False):
    result: List[float]


class JobDetail(TypedDict):
    job: Job
