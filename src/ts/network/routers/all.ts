import {Router} from "./baseRouter"
import {router as PingPongRouter} from "./pingPong"
import {router as EntityRouter} from "./entity"
import {router as EncounterRouter} from "./encounter"
import {router as RollRouter} from "./roll"
import {router as SearchRouter} from "./search"
import {router as StructureRouter} from "./structure"
import {router as MacroRouter} from "./macro"
import {router as UtilityRouter} from "./utility"
import {router as EnvironmentRouter} from "./environment"
import {router as FileSystemRouter} from "./fileSystem"
import {router as Dnd5eRouter} from "./dnd5e"
import {router as SceneRouter} from "./scene"
import {router as CanvasRouter} from "./canvas"
import {router as ChatRouter} from "./chat"
import {router as EffectsRouter} from "./effects"
import {router as SheetScreenshotRouter} from "./sheetScreenshot"
import {router as InteractiveSessionRouter} from "./interactiveSession"
import {router as PlaylistRouter} from "./playlist"
import {router as SceneImageRouter} from "./sceneImage"
import {router as UserRouter} from "./user"
import {router as TransferRouter} from "./transfer"
import {router as RemoteResponseRouter} from "./remoteResponse"
import {router as TableRouter} from "./table"
import {router as TimeRouter} from "./time"
import {router as TargetRouter} from "./targets"
import {router as CompendiumRouter} from "./compendium"
import {router as OwnershipRouter} from "./ownership"
import {router as FilterRouter} from "./filter"
import {router as RollRequestRouter} from "./rollRequest"
import {router as JournalRouter} from "./journal"
import {router as CompendiumIndexRouter} from "./compendiumIndex"
import {router as SummaryRouter} from "./summary"
import {router as PatchRouter} from "./patch"
import {router as FogRouter} from "./fog"
import {router as HpRouter} from "./hp"
import {router as ShowImageRouter} from "./showImage"
import {router as TokensRouter} from "./tokens"
import {router as PlayerPromptRouter} from "./playerPrompt"
import {router as ItemsRouter} from "./items"

export const routers: Router[] = [
    PingPongRouter,
    EntityRouter,
    EncounterRouter,
    RollRouter,
    SearchRouter,
    StructureRouter,
    MacroRouter,
    UtilityRouter,
    EnvironmentRouter,
    FileSystemRouter,
    Dnd5eRouter,
    SceneRouter,
    CanvasRouter,
    ChatRouter,
    EffectsRouter,
    SheetScreenshotRouter,
    InteractiveSessionRouter,
    PlaylistRouter,
    SceneImageRouter,
    UserRouter,
    TransferRouter,
    RemoteResponseRouter,
    TableRouter,
    TimeRouter,
    TargetRouter,
    CompendiumRouter,
    OwnershipRouter,
    FilterRouter,
    RollRequestRouter,
    JournalRouter,
    CompendiumIndexRouter,
    SummaryRouter,
    PatchRouter,
    FogRouter,
    HpRouter,
    ShowImageRouter,
    TokensRouter,
    PlayerPromptRouter,
    ItemsRouter,
]
