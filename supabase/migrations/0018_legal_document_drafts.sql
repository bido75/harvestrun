-- Draft legal documents (version 2026-12-draft-1), seeded from the compliance notes and marked as drafts
-- pending counsel review. They are shown in onboarding and can be accepted, but enforced = false, so they do
-- not block anyone until compliance publishes a counsel-approved version with enforced = true.
insert into legal_documents (doc_key, state_code, version, title, applies_to, body_markdown) values
  ('tos', null, '2026-12-draft-1', 'Terms of Service', '{gig_worker,farmer,customer}', $legal$> **DRAFT, pending counsel review.** This text is a working draft seeded from the HarvestRun compliance notes. It is not final legal language and is not legal advice. Bracketed placeholders are filled in by counsel before this version is published.

# HarvestRun Terms of Service

Counsel prepares one unified platform agreement with these sections:

- Definitions
- Eligibility
- Account Creation
- Identity Verification
- Marketplace Services
- Payment Terms
- Worker Rules
- Farmer Rules
- Customer Rules
- Food Safety
- Delivery Services
- Platform Fees
- Acceptable Use
- Intellectual Property
- Privacy
- Data Retention
- Incident Reporting
- Dispute Resolution
- Arbitration
- Class Action Waiver
- Limitation of Liability
- Indemnification
- Governing Law
- State-Specific Addenda
- Amendment Procedures
- Termination Rights
- Survival Clauses

State-specific addenda (Exhibit A) apply where listed.
$legal$),
  ('privacy_policy', null, '2026-12-draft-1', 'Privacy Policy', '{gig_worker,farmer,customer}', $legal$> **DRAFT, pending counsel review.** This text is a working draft seeded from the HarvestRun compliance notes. It is not final legal language and is not legal advice. Bracketed placeholders are filled in by counsel before this version is published.

PRIVACY POLICY
Farm-to-Table Marketplace

Effective Date: ________

1. INFORMATION WE COLLECT

We collect information directly provided by users, information generated through Platform use, and information received from third-party service providers.

Account Information
Name
Address
Phone number
Email address
Profile information
Identity Verification
Government identification
Date of birth
Selfie verification
Verification results
Payment Information
Bank account information
Tax information
Transaction history
Platform Activity
Gig history
Ratings
Reviews
Messages
Customer service records
Device Information
IP address
Device type
Browser information
App version
Location Data
GPS location during active Gigs
Pickup locations
Delivery locations
2. HOW WE USE INFORMATION

We use information to:

Operate the Platform
Match Workers and Farmers
Process payments
Prevent fraud
Verify identity
Resolve disputes
Improve services
Meet legal obligations
Enforce agreements
3. DATA SHARING

We may share information with:

Farmers

Information necessary to evaluate and manage Gigs, including:

Name
Rating
Work history
Verification status
Service Providers
Payment processors
Cloud providers
Verification providers
Analytics providers
Legal Requirements

When required by:

Court orders
Government requests
Law enforcement
Regulatory authorities
4. DATA RETENTION

We retain information only as long as reasonably necessary for legitimate business, legal, tax, insurance, and security purposes.

Typical retention periods:

Information Type	RetentionTax Records	7 Years
Identity Verification Records	7 Years
Transaction Data	7 Years
Incident Reports	10 Years
Legal Claims	Duration of matter plus applicable statutory period
5. USER RIGHTS

Subject to applicable law, users may request:

Access to personal data
Correction of inaccurate data
Deletion of eligible data
Data portability
Withdrawal of consent

Requests may be submitted to:

privacy@[yourcompany].com

6. SECURITY

Platform employs reasonable safeguards including:

Encryption in transit
Encryption at rest
Access controls
Logging
Multi-factor authentication for administrative access

No security system is guaranteed to be completely secure.

7. CHILDREN

Platform is not intended for individuals under 18 years of age.

8. STATE PRIVACY RIGHTS

Residents of certain states may possess additional rights under applicable privacy laws.

Platform will honor rights required by:

California privacy laws
Colorado privacy laws
Virginia privacy laws
Connecticut privacy laws
Other applicable state laws
9. CONTACT INFORMATION

Privacy inquiries:

Privacy Officer

Privacy inquiries: Privacy Officer, [Company Name], [Address], [Email], [Phone].
$legal$),
  ('data_retention_policy', null, '2026-12-draft-1', 'Data Retention Policy', '{gig_worker,farmer}', $legal$> **DRAFT, pending counsel review.** This text is a working draft seeded from the HarvestRun compliance notes. It is not final legal language and is not legal advice. Bracketed placeholders are filled in by counsel before this version is published.

Data Retention Policy

Farm-to-Table Marketplace

Effective Date: __________

Version: 1.0

1. Purpose

This Data Retention Policy establishes requirements for collecting, storing, retaining, archiving, and deleting information processed by the Platform.

The objectives are to:

Meet legal and regulatory obligations
Preserve evidence for disputes and claims
Protect user privacy
Reduce cybersecurity exposure
Support insurance and litigation needs
2. Data Classification
Class A - Identity Verification Data

Includes:

Name
Date of birth
Government identification
Identity verification reports
Selfie verification records

Retention: 7 years after account closure

Rationale: Fraud prevention, legal defense, regulatory compliance

Class B - Financial Records

Includes:

W-9 forms
Tax reporting records
Payout records
Transaction records
Refund records

Retention: 7 years

Rationale: IRS recordkeeping and financial auditing

Class C - Gig Records

Includes:

Job postings
Job acceptances
GPS logs during active gigs
Delivery confirmations
Completion records

Retention: 7 years

Class D - Messaging Records

Includes:

Worker-farmer communications
Customer support communications
Dispute communications

Retention: 3 years

Class E - Incident Records

Includes:

Complaints
Safety reports
Property damage claims
Injury reports
Fraud investigations

Retention: 10 years

Class F - Insurance and Legal Records

Includes:

Claims
Settlement agreements
Legal notices
Litigation materials

Retention: 10 years minimum or until final resolution, whichever is longer.

3. Data Deletion Requirements

Upon expiration of the applicable retention period:

Platform shall:

Permanently delete data, or
Irreversibly anonymize data

unless preservation is required because of:

Litigation hold
Regulatory inquiry
Insurance claim
Law enforcement request
4. Litigation Hold Procedure

If the Platform becomes aware of:

Lawsuits
Government investigations
Insurance claims
Significant incidents

all potentially relevant records shall be preserved immediately.

Automatic deletion processes must be suspended for affected records.

5. Security Requirements

Restricted-access information includes:

Government IDs
Tax forms
Banking records
Incident investigations

Such information shall:

Be encrypted in transit
Be encrypted at rest
Be access logged
Be role-restricted
$legal$),
  ('worker_ica', null, '2026-12-draft-1', 'Independent Contractor Agreement', '{gig_worker}', $legal$> **DRAFT, pending counsel review.** This text is a working draft seeded from the HarvestRun compliance notes. It is not final legal language and is not legal advice. Bracketed placeholders are filled in by counsel before this version is published.

WORKER AGREEMENT
Independent Contractor Services Agreement

Effective Date: __________

This Independent Contractor Services Agreement ("Agreement") is entered into between [Platform Legal Entity] ("Platform") and the individual accepting this Agreement ("Worker").

By creating an account, accessing the Platform, accepting a Gig, or performing services through the Platform, Worker agrees to be bound by this Agreement.

1. DEFINITIONS

Farmer means any farm, agricultural producer, or business using the Platform.

Customer means any end purchaser of goods or services facilitated through the Platform.

Gig means any task, project, assignment, delivery, harvest, packing, loading, farm labor activity, or related opportunity made available through the Platform.

Platform means the software, applications, websites, APIs, and services operated by Company.

Worker means an individual or legal business entity providing services through the Platform.

2. INDEPENDENT CONTRACTOR RELATIONSHIP

Worker acknowledges and agrees that:

Worker is an independent contractor.
Worker is not an employee of Platform.
Worker is not entitled to employee benefits.
Platform does not control the means or methods of performing services.
Worker may perform services for other businesses, competitors, or platforms.
Worker may refuse any Gig without penalty, except where refusal occurs after acceptance of a Gig.

Nothing in this Agreement creates:

employment;
partnership;
joint venture;
agency;
franchisor/franchisee relationship.
3. ELIGIBILITY

Worker represents and warrants that:

Worker is at least 18 years old.
Worker possesses all required legal authority to enter this Agreement.
Information provided is accurate and complete.
Worker may legally perform services in applicable jurisdictions.

Platform may request additional verification at any time.

4. ACCOUNT VERIFICATION

Worker agrees to provide accurate:

Name
Address
Date of birth
Phone number
Email address
Tax information
Identity documentation

Platform may suspend or terminate access for:

False information
Fraudulent activity
Verification failures
Identity discrepancies
5. ACCEPTANCE OF GIGS

Worker has sole discretion regarding:

Whether to accept Gigs
Number of Gigs accepted
Availability
Work schedule

Once a Gig is accepted, Worker agrees to perform services professionally and in accordance with Gig requirements.

6. WORKER RESPONSIBILITIES

Worker shall:

Arrive on time
Perform work safely
Follow lawful instructions
Maintain respectful conduct
Protect produce and property
Report incidents promptly
Follow food-handling requirements

Worker shall not:

Perform work while impaired
Misrepresent qualifications
Falsify completion records
Circumvent Platform payments
Harass users
Threaten individuals
Damage property intentionally
7. DELIVERY REQUIREMENTS

Workers performing deliveries warrant that:

Driver's license remains valid.
Vehicle is legally registered.
Required insurance is maintained.
Vehicle is reasonably safe to operate.

Worker is solely responsible for:

Traffic violations
Parking violations
Vehicle maintenance
Fuel expenses
Vehicle-related taxes
8. EQUIPMENT USE

Workers may only operate equipment:

They are authorized to operate.
They are trained to operate.
That the Farmer permits them to use.

Worker assumes all risks associated with equipment use to the extent permitted by law.

9. PAYMENT TERMS

Platform facilitates payment processing.

Worker acknowledges:

Earnings are not guaranteed.
Opportunities may fluctuate.
Platform may deduct disclosed fees.
Tax obligations are solely Worker's responsibility.
10. TAXES

Worker is solely responsible for:

Federal taxes
State taxes
Local taxes
Self-employment taxes

Platform may issue tax forms as required by law.

11. SAFETY INCIDENTS

Worker shall notify Platform immediately following:

Workplace injury
Vehicle accident
Property damage
Produce contamination
Theft
Threats or violence

Failure to report may result in account suspension.

12. INSURANCE

Unless otherwise required by law:

Worker is responsible for obtaining any insurance Worker deems necessary, including:

Automobile insurance
Health insurance
Occupational accident coverage
General liability coverage
13. RATINGS AND PERFORMANCE

Platform may evaluate:

Completion rates
Attendance
Customer ratings
Farmer ratings
Safety incidents

Platform may restrict Platform access based upon performance concerns.

14. ACCOUNT SUSPENSION

Platform may suspend or terminate accounts for:

Fraud
Safety violations
Illegal activity
Excessive complaints
Repeated no-shows
Identity verification failures

Suspension decisions remain at Platform's reasonable discretion.

15. INDEMNIFICATION

Worker agrees to indemnify, defend, and hold harmless Platform and its affiliates from claims, damages, losses, liabilities, costs, or expenses arising from:

Worker's conduct
Violations of law
Property damage
Personal injury
Fraudulent acts
Breach of this Agreement
16. LIMITATION OF LIABILITY

TO THE MAXIMUM EXTENT PERMITTED BY LAW:

THE PLATFORM SHALL NOT BE LIABLE FOR INDIRECT, INCIDENTAL, SPECIAL, CONSEQUENTIAL, OR PUNITIVE DAMAGES.

PLATFORM LIABILITY SHALL NOT EXCEED THE GREATER OF:

AMOUNTS PAID TO PLATFORM DURING THE PRECEDING TWELVE MONTHS; OR
$100.
17. DISPUTE RESOLUTION

(Attorney should customize)

Recommended structure:

Informal resolution period
Binding arbitration
Class action waiver
Venue clause
Governing law clause
$legal$),
  ('farmer_agreement', null, '2026-12-draft-1', 'Farmer Agreement', '{farmer}', $legal$> **DRAFT, pending counsel review.** This text is a working draft seeded from the HarvestRun compliance notes. It is not final legal language and is not legal advice. Bracketed placeholders are filled in by counsel before this version is published.

Farmer Agreement
Marketplace Services

The Platform provides technology services that enable Farmers to:

Post agricultural work opportunities
Hire Workers
Arrange produce deliveries
Receive customer orders

The Platform is not the employer of Workers.

Farmer Responsibilities

Farmers agree to:

Provide accurate job descriptions.
Provide safe working conditions.
Comply with applicable labor laws.
Maintain required licenses and permits.
Pay Platform fees and approved Worker compensation.
Safe Farm Requirement

Farmers must provide:

Hazard disclosures.
Safe work areas.
Required safety equipment when applicable.
Equipment instructions for authorized activities.

Farmers may not require Workers to perform unlawful or unsafe acts.

Equipment Usage

Farmers are responsible for ensuring:

Equipment is reasonably maintained.
Safety guards are functional.
Workers receive operational instructions.

The Platform does not certify farm equipment.

Job Posting Standards

Farmers must accurately disclose:

Type of work.
Expected duration.
Physical requirements.
Compensation.
Required skills or certifications.

Misleading job postings may be removed.

Produce and Food Safety

Farmers are responsible for ensuring:

Produce complies with applicable laws.
Products are fit for sale.
Packaging is suitable for transport.
Recalls are promptly reported.
Insurance Responsibility

Farmers are encouraged to maintain:

Farm liability insurance
Property insurance
Vehicle insurance
Workers' compensation coverage where legally required

The Platform does not guarantee coverage for farm-related losses.

Payment Terms

Farmers authorize the Platform to:

Collect customer payments.
Deduct Platform fees.
Process Worker compensation.

Chargebacks, fraud, or payment disputes may result in temporary account restrictions.

Indemnification

Farmers agree to indemnify and hold harmless the Platform from claims arising from:

Unsafe farm conditions
Regulatory violations
Misrepresentations
Product defects
Failure to comply with applicable laws
Limitation of Liability

To the fullest extent permitted by law:

The Platform is a technology marketplace.
The Platform does not supervise farm operations.
The Platform does not guarantee Worker performance.
$legal$),
  ('produce_food_safety', null, '2026-12-draft-1', 'Produce Handling & Food Safety Policy', '{gig_worker,farmer}', $legal$> **DRAFT, pending counsel review.** This text is a working draft seeded from the HarvestRun compliance notes. It is not final legal language and is not legal advice. Bracketed placeholders are filled in by counsel before this version is published.

# Produce Handling & Food Safety Policy

Clean vehicle standards
Food contamination reporting
Produce handling guidelines
Recommended Startup Approach

Workers may not perform work while under the influence of alcohol, illegal drugs, or impairing medications.

Delivery Requirements

Workers performing deliveries must:

Possess a valid driver's license where required.
Maintain legally required vehicle insurance.
Operate roadworthy vehicles.
Transport products according to Platform food-handling standards.
Deliver orders only to authorized recipients.

Workers are solely responsible for compliance with traffic laws.

Produce Handling Standards

Workers agree to:

Maintain clean vehicles and containers.
Protect products from contamination.
Follow temperature-control instructions when provided.
Report damaged or compromised goods immediately.

Farmers additionally confirm that produce complies with applicable law, is fit for sale, is packaged for transport, and that recalls are reported promptly. Cold-chain items travel at or below 40°F.
$legal$),
  ('state_terms_default', null, '2026-12-draft-1', 'Default State Terms', '{gig_worker,farmer}', $legal$> **DRAFT, pending counsel review.** This text is a working draft seeded from the HarvestRun compliance notes. It is not final legal language and is not legal advice. Bracketed placeholders are filled in by counsel before this version is published.

# Default State Terms

Applies in states without a specific addendum. The Terms of Service, Worker Agreement and Farmer Agreement apply as written, subject to any non-waivable rights under the law of your state. If any provision conflicts with applicable state law, that law governs and the rest of the agreement remains in effect.
$legal$),
  ('state_addendum_ca', 'CA', '2026-12-draft-1', 'California Addendum', '{gig_worker,farmer}', $legal$> **DRAFT, pending counsel review.** This text is a working draft seeded from the HarvestRun compliance notes. It is not final legal language and is not legal advice. Bracketed placeholders are filled in by counsel before this version is published.

# California Addendum

Exhibit A to the Terms of Service, Worker Agreement and Farmer Agreement.

Independent Contractor Compliance

Nothing in the Agreement shall:

Require exclusive use of the Platform
Restrict Worker from working for competitors
Require acceptance of any Gig
Require any minimum number of hours

Workers maintain discretion regarding:

Availability
Scheduling
Gig selection
California Consumer Privacy Rights

California residents may request:

Access to personal information
Correction of personal information
Deletion of eligible personal information
Information regarding disclosures and sharing

Privacy requests may be submitted through Platform support channels.

Dispute Resolution

Any arbitration provisions shall be enforced only to the extent permitted by California law.
$legal$),
  ('state_addendum_ny', 'NY', '2026-12-draft-1', 'New York Addendum', '{gig_worker,farmer}', $legal$> **DRAFT, pending counsel review.** This text is a working draft seeded from the HarvestRun compliance notes. It is not final legal language and is not legal advice. Bracketed placeholders are filled in by counsel before this version is published.

# New York Addendum

Exhibit A to the Terms of Service, Worker Agreement and Farmer Agreement.

Contractor Status

The Platform and Worker acknowledge that New York labor laws may impose specific requirements regarding worker classification.

If any provision conflicts with applicable New York law, New York law shall govern.

Wage and Payment Records

The Platform may retain payment, transaction, and job records as required to meet legal obligations.
$legal$),
  ('state_addendum_nj', 'NJ', '2026-12-draft-1', 'New Jersey Addendum', '{gig_worker,farmer}', $legal$> **DRAFT, pending counsel review.** This text is a working draft seeded from the HarvestRun compliance notes. It is not final legal language and is not legal advice. Bracketed placeholders are filled in by counsel before this version is published.

# New Jersey Addendum

Exhibit A to the Terms of Service, Worker Agreement and Farmer Agreement.

Classification Review

Platform reserves the right to request additional documentation from Workers and Farmers necessary to evaluate compliance with applicable laws.

Failure to provide requested documentation may result in suspension.
$legal$),
  ('state_addendum_ma', 'MA', '2026-12-draft-1', 'Massachusetts Addendum', '{gig_worker,farmer}', $legal$> **DRAFT, pending counsel review.** This text is a working draft seeded from the HarvestRun compliance notes. It is not final legal language and is not legal advice. Bracketed placeholders are filled in by counsel before this version is published.

# Massachusetts Addendum

Exhibit A to the Terms of Service, Worker Agreement and Farmer Agreement.

Nothing in the Agreement shall waive any right that cannot legally be waived under Massachusetts law.

If any provision is determined unenforceable, the remaining provisions remain effective.
$legal$),
  ('state_addendum_wa', 'WA', '2026-12-draft-1', 'Washington Addendum', '{gig_worker,farmer}', $legal$> **DRAFT, pending counsel review.** This text is a working draft seeded from the HarvestRun compliance notes. It is not final legal language and is not legal advice. Bracketed placeholders are filled in by counsel before this version is published.

# Washington Addendum

Exhibit A to the Terms of Service, Worker Agreement and Farmer Agreement.

Agricultural Safety

Workers agree to comply with:

Farm safety requirements
Equipment instructions
Hazard disclosures

Farmers must provide notice of known hazardous conditions.
$legal$),
  ('state_addendum_co', 'CO', '2026-12-draft-1', 'Colorado Addendum', '{gig_worker,farmer}', $legal$> **DRAFT, pending counsel review.** This text is a working draft seeded from the HarvestRun compliance notes. It is not final legal language and is not legal advice. Bracketed placeholders are filled in by counsel before this version is published.

# Colorado Addendum

Exhibit A to the Terms of Service, Worker Agreement and Farmer Agreement.

Residents may have privacy rights under applicable Colorado privacy laws, including rights related to access, correction, deletion, and portability of certain personal data.
$legal$),
  ('state_addendum_va', 'VA', '2026-12-draft-1', 'Virginia Addendum', '{gig_worker,farmer}', $legal$> **DRAFT, pending counsel review.** This text is a working draft seeded from the HarvestRun compliance notes. It is not final legal language and is not legal advice. Bracketed placeholders are filled in by counsel before this version is published.

# Virginia Addendum

Exhibit A to the Terms of Service, Worker Agreement and Farmer Agreement.

Virginia residents may exercise privacy rights as provided by applicable law.

The Platform shall process requests consistent with legal requirements and operational security obligations.
$legal$),
  ('state_addendum_ct', 'CT', '2026-12-draft-1', 'Connecticut Addendum', '{gig_worker,farmer}', $legal$> **DRAFT, pending counsel review.** This text is a working draft seeded from the HarvestRun compliance notes. It is not final legal language and is not legal advice. Bracketed placeholders are filled in by counsel before this version is published.

# Connecticut Addendum

Exhibit A to the Terms of Service, Worker Agreement and Farmer Agreement.

Connecticut residents may request:

Access to personal data
Correction of inaccurate data
Deletion of eligible information

Requests shall be handled pursuant to Platform privacy procedures.
$legal$),
  ('state_addendum_tx', 'TX', '2026-12-draft-1', 'Texas Addendum', '{gig_worker,farmer}', $legal$> **DRAFT, pending counsel review.** This text is a working draft seeded from the HarvestRun compliance notes. It is not final legal language and is not legal advice. Bracketed placeholders are filled in by counsel before this version is published.

# Texas Addendum

Exhibit A to the Terms of Service, Worker Agreement and Farmer Agreement.

Workers acknowledge responsibility for:

Tax obligations
Insurance obligations
Business expenses
Vehicle expenses

Participation does not guarantee a minimum number of gigs or earnings.
$legal$),
  ('state_addendum_fl', 'FL', '2026-12-draft-1', 'Florida Addendum', '{gig_worker,farmer}', $legal$> **DRAFT, pending counsel review.** This text is a working draft seeded from the HarvestRun compliance notes. It is not final legal language and is not legal advice. Bracketed placeholders are filled in by counsel before this version is published.

# Florida Addendum

Exhibit A to the Terms of Service, Worker Agreement and Farmer Agreement.

Workers agree to comply with all applicable transportation, food-handling, and safety requirements imposed by state law.
$legal$)
on conflict (doc_key, version) do nothing;
